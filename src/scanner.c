#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

// The scanner gives the layout of the lines to the grammar:
//
// - _eol ends a line. A line that only holds a comment still ends with an
//   _eol: the grammar accepts it as an empty statement.
// - _indent and _dedent open and close the body of a target. Like in
//   Earthly, a line is indented or not: the depth of the indentation does
//   not matter. A comment line takes the indentation of the next line that
//   holds more than a comment, so that a comment at the start of a line
//   does not close the body of a target.
// - _error_sentinel is never valid in the grammar. Tree-sitter marks every
//   token as valid during error recovery, so a valid _error_sentinel tells
//   the scanner that the parser is recovering from an error.
//
// The blank lines go to the _indent or _dedent that follows them, or else to
// an _eol, so that the grammar never sees an empty line. An _indent or a
// _dedent then has a width when blank lines separate the targets. This
// matters for incremental parsing: the parser merges its stack versions only
// once a token moves it forward. Until then, the nodes it builds cannot be
// reused.

enum TokenType {
  EOL,
  INDENT,
  DEDENT,
  ERROR_SENTINEL,
};

typedef struct {
  // Whether the scanner is in the body of a target.
  bool indented;
  // Whether the scanner already ended a last line that has no line ending.
  bool eof_eol;
} Scanner;

void *tree_sitter_earthfile_external_scanner_create(void) { return ts_calloc(1, sizeof(Scanner)); }

void tree_sitter_earthfile_external_scanner_destroy(void *payload) { ts_free(payload); }

unsigned tree_sitter_earthfile_external_scanner_serialize(void *payload, char *buffer) {
  Scanner *scanner = payload;
  buffer[0] = scanner->indented;
  buffer[1] = scanner->eof_eol;
  return 2;
}

void tree_sitter_earthfile_external_scanner_deserialize(void *payload, const char *buffer, unsigned length) {
  Scanner *scanner = payload;
  scanner->indented = length > 0 && buffer[0];
  scanner->eof_eol = length > 1 && buffer[1];
}

static inline void advance(TSLexer *lexer) { lexer->advance(lexer, false); }

static inline void skip(TSLexer *lexer) { lexer->advance(lexer, true); }

static inline bool is_blank(int32_t c) { return c == ' ' || c == '\t' || c == '\f'; }

static inline bool is_line_ending(int32_t c) { return c == '\n' || c == '\r'; }

// Consume one line ending: \n, \r\n or \r.
static void advance_line_ending(TSLexer *lexer) {
  if (lexer->lookahead == '\r') {
    advance(lexer);
  }
  if (lexer->lookahead == '\n') {
    advance(lexer);
  }
}

// Tell whether the next line that holds more than a comment is indented.
// The lexer must be at the start of a line. The function consumes the blank
// lines that come first, and marks the end of the token after them. It reads
// past the comment lines that follow without marking them.
static bool next_line_is_indented(TSLexer *lexer, bool *blank_lines) {
  bool comment = false;
  for (;;) {
    bool indented = false;
    while (is_blank(lexer->lookahead)) {
      indented = true;
      advance(lexer);
    }
    if (lexer->lookahead == '#') {
      comment = true;
      while (!lexer->eof(lexer) && !is_line_ending(lexer->lookahead)) {
        advance(lexer);
      }
    } else if (!is_line_ending(lexer->lookahead)) {
      return indented && !lexer->eof(lexer);
    }
    if (lexer->eof(lexer)) {
      return false;
    }
    advance_line_ending(lexer);
    if (!comment) {
      lexer->mark_end(lexer);
      *blank_lines = true;
    }
  }
}

static inline bool is_letter(int32_t c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }

// Tell whether the line is the header of a target, like "foo:" or "FOO:".
// The line must start with a letter.
static bool line_is_target_header(TSLexer *lexer) {
  while (is_letter(lexer->lookahead) || (lexer->lookahead >= '0' && lexer->lookahead <= '9') ||
         lexer->lookahead == '.' || lexer->lookahead == '-' || lexer->lookahead == '_') {
    advance(lexer);
  }
  if (lexer->lookahead != ':') {
    return false;
  }
  advance(lexer);
  while (is_blank(lexer->lookahead)) {
    advance(lexer);
  }
  return lexer->eof(lexer) || is_line_ending(lexer->lookahead) || lexer->lookahead == '#';
}

bool tree_sitter_earthfile_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid_symbols) {
  Scanner *scanner = payload;
  bool recovering = valid_symbols[ERROR_SENTINEL];
  // The tokens have no width unless the scanner marks a later end.
  lexer->mark_end(lexer);

  // At the start of a line, open or close the body of a target.
  if (lexer->get_column(lexer) == 0 && !recovering && (valid_symbols[INDENT] || valid_symbols[DEDENT])) {
    bool blank_lines = false;
    bool indented = next_line_is_indented(lexer, &blank_lines);
    if (indented && !scanner->indented && valid_symbols[INDENT]) {
      scanner->indented = true;
      lexer->result_symbol = INDENT;
      return true;
    }
    if (!indented && scanner->indented && valid_symbols[DEDENT]) {
      scanner->indented = false;
      lexer->result_symbol = DEDENT;
      return true;
    }
    if (blank_lines && valid_symbols[EOL]) {
      lexer->result_symbol = EOL;
      return true;
    }
    return false;
  }

  // The header of a target closes the body of the previous target, even
  // where the grammar does not expect it, like in an IF that misses its
  // END. The parser then sees the error there, instead of in all the
  // following targets.
  if (lexer->get_column(lexer) == 0 && scanner->indented && !recovering && is_letter(lexer->lookahead)) {
    if (!line_is_target_header(lexer)) {
      return false;
    }
    scanner->indented = false;
    lexer->result_symbol = DEDENT;
    return true;
  }

  while (is_blank(lexer->lookahead)) {
    skip(lexer);
  }
  lexer->mark_end(lexer);
  if (valid_symbols[EOL] && is_line_ending(lexer->lookahead)) {
    advance_line_ending(lexer);
    lexer->mark_end(lexer);
    // Also consume the blank lines that follow, unless they can go to the
    // _dedent that closes the body of a target.
    while (!scanner->indented) {
      while (is_blank(lexer->lookahead)) {
        advance(lexer);
      }
      if (!is_line_ending(lexer->lookahead)) {
        break;
      }
      advance_line_ending(lexer);
      lexer->mark_end(lexer);
    }
    lexer->result_symbol = EOL;
    return true;
  }
  // At the end of the file, the scanner only emits tokens of no width. It
  // emits none during error recovery, where they could let the parser loop
  // forever.
  if (!lexer->eof(lexer) || recovering) {
    return false;
  }
  // The last line of the file may have no line ending. The scanner ends it
  // once.
  if (valid_symbols[EOL] && lexer->get_column(lexer) > 0 && !scanner->eof_eol) {
    scanner->eof_eol = true;
    lexer->result_symbol = EOL;
    return true;
  }
  if (valid_symbols[DEDENT] && scanner->indented) {
    scanner->indented = false;
    lexer->result_symbol = DEDENT;
    return true;
  }
  return false;
}
