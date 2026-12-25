#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

#include <string.h>

// The scanner gives the layout of the lines to the grammar:
//
// - _eol ends a line. A line that only holds a comment still ends with an
//   _eol: the grammar accepts it as an empty statement.
// - _indent and _dedent open and close the body of a target. Like in
//   Earthly, a line is indented or not: the depth of the indentation does
//   not matter. A comment line takes the indentation of the next line that
//   holds more than a comment, so that a comment at the start of a line
//   does not close the body of a target.
// - _double_quoted_eol and _single_quoted_eol are the line ends inside a quoted
//   string. When the string misses its closing quote, the scanner emits an
//   _eol instead. The parser then sees the error at the end of the line, and
//   inserts the missing quote, instead of reading the next lines as a string.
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
  DOUBLE_QUOTED_EOL,
  SINGLE_QUOTED_EOL,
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

static inline bool is_identifier_char(int32_t c) {
  return is_letter(c) || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_';
}

// Tell whether the line is the header of a target, like "foo:" or "FOO:".
// The lexer must be in or after the name of the target.
static bool line_is_target_header(TSLexer *lexer) {
  while (is_identifier_char(lexer->lookahead)) {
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

// The first word of each command, and of the other lines of the blocks.
static const char *const KEYWORDS[] = {
    "ADD", "ARG", "BUILD", "CACHE", "CATCH", "CMD", "COMMAND", "COPY", "DO", "ELSE", "END", "ENTRYPOINT",
    "ENV", "EXPOSE", "FINALLY", "FOR", "FROM", "FUNCTION", "GIT", "HEALTHCHECK", "HOST", "IF", "IMPORT",
    "LABEL", "LET", "LOCALLY", "ONBUILD", "PIPELINE", "PROJECT", "RUN", "SAVE", "SET", "SHELL", "STOPSIGNAL",
    "TRIGGER", "TRY", "USER", "VERSION", "VOLUME", "WAIT", "WITH", "WORKDIR",
};

// Tell whether the line starts with a command, or is the header of a target.
static bool line_is_statement(TSLexer *lexer, bool indented) {
  char word[16];
  unsigned length = 0;
  if (!is_letter(lexer->lookahead)) {
    return false;
  }
  while (is_identifier_char(lexer->lookahead) && length < sizeof(word) - 1) {
    word[length++] = (char)lexer->lookahead;
    advance(lexer);
  }
  word[length] = '\0';
  if (is_blank(lexer->lookahead) || is_line_ending(lexer->lookahead) || lexer->eof(lexer)) {
    for (unsigned i = 0; i < sizeof(KEYWORDS) / sizeof(KEYWORDS[0]); i++) {
      if (strcmp(word, KEYWORDS[i]) == 0) {
        return true;
      }
    }
  }
  return !indented && line_is_target_header(lexer);
}

// Tell whether a quoted string goes on after a line end, or misses its closing
// quote. The lexer must be at the start of a line.
//
// A string may span several lines, and may even hold an Earthfile. The
// function takes the quote as missing when the next line starts a command or
// a target, and the next quote does not exist or looks like the start of
// another string: "RUN echo "foo"" rather than "RUN foo" > Earthfile".
static bool string_goes_on(TSLexer *lexer, int32_t quote) {
  bool indented = false;
  // The blank lines and the comments may be in the string or after it.
  while (is_blank(lexer->lookahead) || is_line_ending(lexer->lookahead) || lexer->lookahead == '#') {
    indented = is_blank(lexer->lookahead);
    if (lexer->lookahead == '#') {
      bool after_letter = false;
      while (!lexer->eof(lexer) && !is_line_ending(lexer->lookahead)) {
        bool is_quote = lexer->lookahead == quote;
        bool apostrophe = is_quote && after_letter;
        after_letter = is_letter(lexer->lookahead);
        advance(lexer);
        // The line is not a comment if it closes the string, but the
        // apostrophe of "isn't" does not close it.
        if (is_quote && !(apostrophe && is_letter(lexer->lookahead))) {
          return true;
        }
      }
    } else {
      advance(lexer);
    }
  }
  if (lexer->eof(lexer)) {
    return false;
  }
  if (!line_is_statement(lexer, indented)) {
    return true;
  }
  int32_t previous = ' ';
  bool line_start = false;
  while (!lexer->eof(lexer) && lexer->lookahead != quote) {
    if (line_start && lexer->lookahead == '#') {
      // An apostrophe in a comment is not a quote.
      while (!lexer->eof(lexer) && !is_line_ending(lexer->lookahead)) {
        advance(lexer);
      }
      continue;
    }
    line_start = is_line_ending(lexer->lookahead) || (line_start && is_blank(lexer->lookahead));
    previous = lexer->lookahead;
    advance(lexer);
    if (previous == '\\' && !lexer->eof(lexer)) {
      line_start = is_line_ending(lexer->lookahead);
      advance(lexer);
    }
  }
  if (lexer->eof(lexer)) {
    return false;
  }
  // A quote alone at the start of a line closes a string. Elsewhere, a quote
  // opens a string when it is at the start of a word.
  return line_start || !(is_blank(previous) || previous == '=' || previous == '(' || previous == '[' ||
                         previous == ',' || previous == '"' || previous == '\'');
}

bool tree_sitter_earthfile_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid_symbols) {
  Scanner *scanner = payload;
  bool recovering = valid_symbols[ERROR_SENTINEL];
  // The tokens have no width unless the scanner marks a later end.
  lexer->mark_end(lexer);

  // Inside a quoted string, only the line ends matter.
  if (!recovering && (valid_symbols[DOUBLE_QUOTED_EOL] || valid_symbols[SINGLE_QUOTED_EOL])) {
    bool is_double = valid_symbols[DOUBLE_QUOTED_EOL];
    if (lexer->eof(lexer) && lexer->get_column(lexer) > 0 && !scanner->eof_eol) {
      scanner->eof_eol = true;
      lexer->result_symbol = EOL;
      return true;
    }
    if (!is_line_ending(lexer->lookahead)) {
      return false;
    }
    advance_line_ending(lexer);
    lexer->mark_end(lexer);
    lexer->result_symbol =
        !string_goes_on(lexer, is_double ? '"' : '\'') ? EOL : is_double ? DOUBLE_QUOTED_EOL : SINGLE_QUOTED_EOL;
    return true;
  }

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
