const _string_base_tokens = "()[]{}$/,:@=+.-";
function extra_tokens(except) {
  let res = [];
  for (const c of _string_base_tokens) {
    if (!except.includes(c)) {
      res.push(c);
    }
  }
  return res;
}

function extra_immediate_tokens(except) {
  return extra_tokens(except).map((t) => token.immediate(t));
}

// The commands of a block.
function commands($) {
  return [
    $.add_command,
    $.arg_command,
    $.build_command,
    $.cache_command,
    $.cmd_command,
    $.copy_command,
    $.do_command,
    $.entrypoint_command,
    $.env_command,
    $.expose_command,
    $.for_command,
    $.from_command,
    $.from_dockerfile_command,
    $.function_command,
    $.git_clone_command,
    $.healthcheck_command,
    $.host_command,
    $.if_command,
    $.import_command,
    $.let_command,
    $.label_command,
    $.locally_command,
    $.onbuild_command,
    $.pipeline_command,
    $.project_command,
    $.run_command,
    $.save_artifact_command,
    $.save_image_command,
    $.set_command,
    $.shell_command,
    $.stopsignal_command,
    $.trigger_command,
    $.try_command,
    $.user_command,
    $.volume_command,
    $.wait_command,
    $.with_docker_command,
    $.workdir_command,
  ];
}

module.exports = grammar({
  name: "earthfile",

  // The scanner ends the lines, and opens and closes the bodies of the
  // targets. A line ending is not an extra: a command ends with its line.
  // In a quoted string, a line end is a token of its own, so that the scanner
  // can end the line of a string that misses its closing quote.
  externals: ($) => [
    $._eol,
    $._indent,
    $._dedent,
    $._double_quoted_eol,
    $._single_quoted_eol,
    $._error_sentinel,
  ],

  extras: ($) => [/[ \t\f]+/, $.line_continuation, $.comment, $.line_continuation_comment],

  conflicts: ($) => [
    [$._immediate_identifier, $._immediate_string_base],
    [$._immediate_identifier, $.unquoted_string],
    [$._immediate_string_base, $.identifier],
    [$._string_base],
    [$._string_base, $.identifier],
    [$.build_arg],
    [$.earthfile_ref, $._expansions],
    [$.earthfile_ref, $.image_name],
    [$.earthfile_ref, $.image_name, $.unquoted_string],
    [$.earthfile_ref, $.unquoted_string],
    [$.image_name, $.unquoted_string],
    [$.string],
    [$.shell_fragment, $.string_array],
    [$.string_array, $.unquoted_string],
    [$.target_artifact],
    [$.unquoted_string],
    [$.unquoted_string_with_spaces],
    [$.variable, $._immediate_string_base],
    [$.variable, $._string_base],
  ],

  rules: {
    // main rule, for the whole file
    // it must be the first rule in the list
    source_file: ($) =>
      seq(
        optional($._leading_eols),
        optional(seq($.version_command, optional($._leading_eols))),
        optional(field("base_target", alias($._top_block, $.block))),
        // The line ends between the targets belong to the file. The parser
        // then lexes the first token of a target in a state that accepts the
        // same tokens as the state after the previous target. It needs this
        // to reuse the target after an edit.
        repeat(choice($.target, $._after_target, $._eol)),
      ),
    // The line ends before the first command belong to the start of the
    // file, so that the commands after them form the base target. The rule
    // is recursive rather than a repeat, so that its precedence applies to
    // its own reductions.
    _leading_eols: ($) => prec.right(1, seq($._eol, optional($._leading_eols))),

    // the root commands/elements
    project_command: ($) =>
      seq(
        "PROJECT",
        field("org_name", $.identifier),
        token.immediate("/"),
        field("project_name", $.identifier),
        $._eol,
      ),

    target: ($) => seq($._target_header, $._eol, optional(seq($._indent, optional($.block), $._dedent))),
    // The parser reduces the header before the line end. When the colon is
    // missing, error recovery can then insert it.
    _target_header: ($) => seq(field("name", $.identifier), ":"),

    version_command: ($) =>
      seq(
        "VERSION",
        field("options", optional(alias($.version_options, $.options))),
        field("version", $.version_major_minor),
        $._eol,
      ),
    version_options: ($) => repeat1($.feature_flag),

    // the target commands
    arg_command: ($) =>
      seq(
        "ARG",
        field("options", optional(alias($.arg_options, $.options))),
        field("name", $.variable),
        optional(seq("=", field("default_value", optional(alias($.string_with_spaces, $.string))))),
        $._eol,
      ),
    arg_options: ($) => repeat1(choice($.description, $.global, $.required, $.unknown_option)),

    build_command: ($) =>
      seq(
        "BUILD",
        field("options", optional(alias($.build_options, $.options))),
        choice($.target_ref, alias($._expanded_ref, $.string), alias($._quoted_ref, $.string)),
        optional($.build_args),
        $._eol,
      ),
    build_options: ($) =>
      repeat1(
        choice($.auto_skip, $.allow_privileged, $.build_arg_deprecated, $.pass_args, $.platform, $.unknown_option),
      ),

    // Earthly parses ADD, ONBUILD, SHELL and STOPSIGNAL, but does not support
    // them: they take the arguments they have in a Dockerfile.
    add_command: ($) =>
      seq(
        "ADD",
        field("options", optional(alias($.add_options, $.options))),
        repeat1(field("src", $.string)),
        field("dest", $.string),
        $._eol,
      ),
    add_options: ($) => repeat1(choice($.chmod, $.chown, $.unknown_option)),

    cache_command: ($) =>
      seq(
        "CACHE",
        field("options", optional(alias($.cache_options, $.options))),
        field("mount_point", $.string),
        $._eol,
      ),
    cache_options: ($) => repeat1(choice($.chmod, $.id, $.persist, $.sharing, $.unknown_option)),

    cmd_command: ($) => seq("CMD", choice($.shell_fragment, $.string_array), $._eol),

    copy_command: ($) =>
      seq(
        "COPY",
        field("options", optional(alias($.copy_options, $.options))),
        repeat1(field("src", choice($.target_artifact, $.target_artifact_build_args, $.string))),
        field("dest", $.string),
        $._eol,
      ),
    copy_options: ($) =>
      repeat1(
        choice(
          $.allow_privileged,
          $.build_arg_deprecated,
          $.chmod,
          $.chown,
          $.dir,
          $.from,
          $.if_exists,
          $.keep_own,
          $.keep_ts,
          $.pass_args,
          $.platform,
          $.symlink_no_follow,
          $.unknown_option,
        ),
      ),

    do_command: ($) =>
      seq(
        "DO",
        field("options", optional(alias($.do_options, $.options))),
        choice(alias($.target_ref, $.function_ref), alias($._quoted_ref, $.string)),
        optional($.build_args),
        $._eol,
      ),
    do_options: ($) => repeat1(choice($.allow_privileged, $.pass_args, $.unknown_option)),

    entrypoint_command: ($) => seq("ENTRYPOINT", choice($.shell_fragment, $.string_array), $._eol),

    env_command: ($) =>
      seq(
        "ENV",
        field("key", $.variable),
        optional(token(prec(5, "="))),
        field("value", alias($.string_with_spaces, $.string)),
        $._eol,
      ),

    expose_command: ($) => seq("EXPOSE", repeat($.string), $._eol),

    for_command: ($) =>
      seq(
        "FOR",
        field("options", optional(alias($.for_options, $.options))),
        field("name", $.variable),
        "IN",
        field("values", $.strings),
        $._eol,
        optional($.block),
        "END",
        $._eol,
      ),
    for_options: ($) => repeat1(choice($.sep, $.privileged, $.ssh, $.no_cache, $.mount, $.secret, $.unknown_option)),

    from_command: ($) =>
      seq(
        "FROM",
        field("options", optional(alias($.from_options, $.options))),
        choice($.target_ref, $.image_spec, alias($._quoted_ref, $.string)),
        optional($.build_args),
        $._eol,
      ),
    from_options: ($) => repeat1(choice($.platform, $.allow_privileged, $.pass_args, $.unknown_option)),

    from_dockerfile_command: ($) =>
      seq(
        "FROM DOCKERFILE",
        field("options", optional(alias($.from_dockerfile_options, $.options))),
        field("context", choice($.target_artifact, $.target_artifact_build_args, $.string)),
        $._eol,
      ),
    from_dockerfile_options: ($) =>
      repeat1(
        choice($.allow_privileged, $.docker_build_arg, $.docker_file, $.docker_target, $.platform, $.unknown_option),
      ),

    function_command: ($) => seq(choice("FUNCTION", "COMMAND"), $._eol),

    git_clone_command: ($) =>
      seq(
        "GIT CLONE",
        field("options", optional(alias($.git_clone_options, $.options))),
        field("url", $.string),
        field("dest", $.string),
        $._eol,
      ),
    git_clone_options: ($) => repeat1(choice($.branch, $.keep_ts, $.unknown_option)),

    healthcheck_command: ($) =>
      seq(
        "HEALTHCHECK",
        field("options", optional(alias($.healthcheck_options, $.options))),
        choice("NONE", seq("CMD", field("command", choice($.string_array, $.shell_fragment)))),
        $._eol,
      ),
    healthcheck_options: ($) =>
      repeat1(choice($.interval, $.retries, $.start_interval, $.start_period, $.timeout, $.unknown_option)),

    host_command: ($) => seq("HOST", field("name", $.string), field("ip", $.string), $._eol),

    if_command: ($) =>
      seq(
        "IF",
        $._conditional_block,
        repeat(field("alternative", $.elif_block)),
        optional(field("alternative", $.else_block)),
        "END",
        $._eol,
      ),

    import_command: ($) =>
      seq(
        "IMPORT",
        field("options", optional(alias($.import_options, $.options))),
        choice($.earthfile_ref, $.string),
        optional(seq("AS", field("alias", $.identifier))),
        $._eol,
      ),
    import_options: ($) => repeat1(choice($.allow_privileged, $.unknown_option)),

    let_command: ($) =>
      seq(
        "LET",
        field("name", $.variable),
        token.immediate("="),
        field("value", alias($.string_with_spaces, $.string)),
        $._eol,
      ),

    label_command: ($) => seq("LABEL", repeat($.label), $._eol),

    locally_command: ($) => seq("LOCALLY", $._eol),

    onbuild_command: ($) => seq("ONBUILD", field("command", $.shell_fragment), $._eol),

    pipeline_command: ($) =>
      seq("PIPELINE", field("options", optional(alias($.pipeline_options, $.options))), $._eol),
    pipeline_options: ($) => repeat1(choice($.no_pipeline_cache, $.push, $.unknown_option)),

    run_command: ($) =>
      seq(
        "RUN",
        field("options", optional(alias($.run_options, $.options))),
        optional(token(prec(5, "-- "))),
        // RUN --entrypoint runs the entrypoint of the image, without command.
        optional(field("command", choice($.string_array, $.shell_fragment))),
        $._eol,
      ),
    run_options: ($) =>
      repeat1(
        choice(
          $.aws,
          $.entrypoint,
          $.interactive,
          $.mount,
          $.network_none,
          $.no_cache,
          $.privileged,
          $.oidc,
          $.push,
          $.raw_output,
          $.secret,
          $.ssh,
          $.unknown_option,
        ),
      ),

    save_artifact_command: ($) =>
      seq(
        "SAVE ARTIFACT",
        field("options", optional(alias($.save_artifact_options, $.options))),
        field("src", $.string),
        optional(field("dest", $.string)),
        optional(seq("AS LOCAL", field("local_dest", $.string))),
        $._eol,
      ),
    save_artifact_options: ($) =>
      repeat1(choice($.if_exists, $.force, $.keep_own, $.keep_ts, $.symlink_no_follow, $.unknown_option)),

    save_image_command: ($) =>
      seq(
        "SAVE IMAGE",
        field("options", optional(alias($.save_image_options, $.options))),
        optional(field("images", $.images)),
        $._eol,
      ),
    save_image_options: ($) =>
      repeat1(choice($.cache_from, $.cache_hint, $.push, $.without_earthly_labels, $.unknown_option)),

    set_command: ($) =>
      seq(
        "SET",
        field("name", $.variable),
        token.immediate("="),
        field("value", alias($.string_with_spaces, $.string)),
        $._eol,
      ),

    shell_command: ($) => seq("SHELL", $.string_array, $._eol),

    stopsignal_command: ($) => seq("STOPSIGNAL", field("signal", $.string), $._eol),

    trigger_command: ($) =>
      seq("TRIGGER", field("event", $.string), optional(field("branch", $.string)), $._eol),

    try_command: ($) =>
      seq(
        "TRY",
        $._eol,
        optional(field("body", $.block)),
        optional(seq("CATCH", $._eol, field("catch", optional(alias($._save_artifact_block, $.block))))),
        optional(seq("FINALLY", $._eol, field("finally", optional(alias($._save_artifact_block, $.block))))),
        "END",
        $._eol,
      ),
    // The CATCH and FINALLY blocks only hold SAVE ARTIFACT commands.
    _save_artifact_block: ($) => repeat1(choice($.save_artifact_command, $._eol)),

    user_command: ($) =>
      seq(
        "USER",
        choice(
          seq(
            field("user", choice($.identifier, $.number)),
            optional(seq(token.immediate(":"), field("group", choice($.identifier, $.number)))),
          ),
          $.string,
        ),
        $._eol,
      ),

    volume_command: ($) => seq("VOLUME", choice($.string_array, repeat1($.string)), $._eol),

    wait_command: ($) => seq("WAIT", $._eol, optional($.block), "END", $._eol),

    with_docker_command: ($) =>
      seq(
        "WITH DOCKER",
        field("options", optional(alias($.with_docker_options, $.options))),
        $._eol,
        repeat($._eol),
        $.run_command,
        repeat($._eol),
        "END",
        $._eol,
      ),
    with_docker_options: ($) =>
      repeat1(
        choice($.allow_privileged, $.cache_id, $.compose, $.load, $.platform, $.pull, $.service, $.unknown_option),
      ),

    workdir_command: ($) => seq("WORKDIR", $.string, $._eol),

    // code blocks
    // A line that only holds a comment ends with an _eol, like an empty
    // statement.
    block: ($) => prec.right(repeat1(choice($._eol, ...commands($)))),
    // The base target starts with a command: the line ends before it belong to
    // the file.
    _top_block: ($) => prec.right(seq(choice(...commands($)), repeat(choice($._eol, ...commands($))))),
    // Commands after a target are not valid. They come up while typing the
    // header of a target, though: the grammar accepts them, so that error
    // recovery does not need to discard the targets before them. Their lower
    // precedence leaves the commands before the first target to the base
    // target.
    _after_target: ($) => prec(-1, $._top_block),
    _conditional_block: ($) =>
      seq(
        field("options", optional(alias($._conditional_block_options, $.options))),
        field("condition", $.shell_fragment),
        $._eol,
        field("body", optional($.block)),
      ),
    _conditional_block_options: ($) =>
      repeat1(choice($.ssh, $.privileged, $.no_cache, $.mount, $.secret, $.unknown_option)),
    elif_block: ($) => seq("ELSE IF", $._conditional_block),
    else_block: ($) => seq("ELSE", $._eol, field("body", optional($.block))),

    // command elements
    // The name of a target in a reference, which may hold expansions.
    _immediate_identifier: ($) =>
      seq(
        choice($._immediate_string_base_alpha, alias($._immediate_expansion, $.expansion)),
        repeat(
          choice(
            $._immediate_string_base_alpha,
            $._immediate_string_base_num,
            token.immediate("."),
            token.immediate("-"),
            alias($._immediate_expansion, $.expansion),
          ),
        ),
      ),
    earthfile_ref: ($) =>
      seq(
        choice($._string_base, $.expansion, ...extra_tokens("+$=")),
        repeat(
          prec.left(
            choice(
              $._immediate_string_base,
              ...extra_immediate_tokens("+$="),
              alias($._immediate_escape_sequence, $.escape_sequence),
              alias($._immediate_expansion, $.expansion),
            ),
          ),
        ),
      ),
    function_ref: (_) => "dummy node to be used as an alias for target_ref",
    identifier: ($) =>
      seq(
        $._string_base_alpha,
        repeat(
          choice(
            $._immediate_string_base_alpha,
            $._immediate_string_base_num,
            token.immediate("."),
            token.immediate("-"),
          ),
        ),
      ),
    image_spec: ($) =>
      seq(
        field("name", $.image_name),
        optional(seq(token.immediate(":"), field("tag", $.image_tag))),
        optional(seq(token.immediate("@"), field("digest", $.image_digest))),
      ),
    image_name: ($) =>
      seq(
        choice($._string_base, $.expansion),
        repeat(
          prec.left(
            choice(
              $._immediate_string_base,
              token.immediate("/"),
              token.immediate("-"),
              token.immediate("."),
              alias($._immediate_expansion, $.expansion),
            ),
          ),
        ),
      ),
    image_tag: ($) =>
      seq(
        choice($._immediate_string_base_alpha, $._immediate_string_base_num, alias($._immediate_expansion, $.expansion)),
        repeat(
          choice(
            $._immediate_string_base_alpha,
            $._immediate_string_base_num,
            token.immediate("."),
            token.immediate("-"),
            alias($._immediate_expansion, $.expansion),
          ),
        ),
      ),
    image_digest: ($) =>
      seq(
        choice($._immediate_string_base_alpha, $._immediate_string_base_num),
        repeat(choice($._immediate_string_base_alpha, $._immediate_string_base_num, token.immediate(":"))),
      ),
    images: ($) => repeat1(choice($.image_spec, $.string)),
    label: ($) =>
      seq(field("label", $.identifier), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    number: (_) => /\d+/,
    options: (_) => "dummy node to use as an alias in the command options",
    shell_fragment: ($) =>
      repeat1(
        choice(
          $._string_base,
          ...extra_tokens("\"'"),
          $._immediate_escape_sequence,
          seq(
            '"',
            repeat(
              choice(
                token.immediate(prec(15, /[^"\\\x00\r\n]+/)),
                $._double_quoted_eol,
                $._immediate_escape_sequence,
              ),
            ),
            '"',
          ),
          seq("'", repeat(choice($._single_quoted_content, $._single_quoted_eol, $._immediate_escape_sequence)), "'"),
        ),
      ),
    string_array: ($) =>
      prec.dynamic(
        10,
        choice(seq("[", "]"), seq("[", repeat(seq($.double_quoted_string, ",")), $.double_quoted_string, "]")),
      ),
    // A reference may be a string that only holds expansions, like "$TARGET",
    // or a quoted string. It is not any string, which would also match a
    // reference like "+foo": the parser would then keep two versions of the
    // command up to its end.
    _expanded_ref: ($) => alias($._expansions, $.unquoted_string),
    _quoted_ref: ($) => choice($.double_quoted_string, $.single_quoted_string),
    _expansions: ($) => seq($.expansion, repeat(alias($._immediate_expansion, $.expansion))),
    target_ref: ($) =>
      seq(
        optional(field("earthfile", $.earthfile_ref)),
        "+",
        field("name", alias($._immediate_identifier, $.identifier)),
      ),
    target_ref_with_build_args: ($) => seq(token(prec(5, "(")), $.target_ref, $.build_args, token(prec(5, ")"))),
    // TODO: use fields
    target_artifact: ($) =>
      seq($.target_ref, token.immediate("/"), optional(alias($._immediate_unquoted_string, $.unquoted_string))),
    // TODO: use fields
    target_artifact_build_args: ($) =>
      seq(
        token(prec(5, "(")),
        choice(
          seq($.target_ref, token.immediate("/"), alias($._immediate_unquoted_string, $.unquoted_string)),
          $.string,
        ),
        optional($.build_args),
        token(prec(5, ")")),
      ),
    variable: ($) =>
      seq($._string_base_alpha, repeat(choice($._immediate_string_base_alpha, $._immediate_string_base_num))),
    version_major_minor: (_) => /[0-9]+\.[0-9]+/,

    // options
    allow_privileged: (_) => token(prec(5, "--allow-privileged")),
    auto_skip: (_) => token(prec(5, "--auto-skip")),
    aws: ($) => token(prec(5, "--aws")),
    branch: ($) =>
      seq(token(prec(5, "--branch")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    build_arg: ($) =>
      seq(
        choice(token(prec(5, "--")), "-"),
        field("name", alias($._immediate_variable, $.variable)),
        choice(seq(token.immediate("="), optional(field("value", $.string))), field("value", $.string)),
      ),
    build_args: ($) => repeat1($.build_arg),
    build_arg_deprecated: ($) =>
      seq(token(prec(5, "--build-arg")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    cache_id: ($) =>
      seq(token(prec(5, "--cache-id")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    cache_from: ($) =>
      seq(token(prec(5, "--cache-from")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    cache_hint: (_) => token(prec(5, "--cache-hint")),
    chmod: ($) =>
      seq(token(prec(5, "--chmod")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    chown: ($) =>
      seq(token(prec(5, "--chown")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    compose: ($) =>
      seq(token(prec(5, "--compose")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    description: ($) =>
      seq(token(prec(5, "--description")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    dir: (_) => token(prec(5, "--dir")),
    docker_build_arg: ($) =>
      seq(
        token(prec(5, "--build-arg")),
        choice(token.immediate(" "), token.immediate("=")),
        field("key", $.identifier),
        choice(token.immediate(" "), token.immediate("=")),
        field("value", $.string),
      ),
    docker_file: ($) =>
      seq(
        token(prec(5, "-f")),
        choice(token.immediate(" "), token.immediate("=")),
        field("value", choice($.target_artifact, $.target_artifact_build_args, $.string)),
      ),
    docker_target: ($) =>
      seq(token(prec(5, "--target")), choice(token.immediate(" "), token.immediate("=")), field("value", $.identifier)),
    entrypoint: (_) => token(prec(5, "--entrypoint")),
    feature_flag: (_) => /--[a-zA-Z0-9\-]+/,
    force: (_) => token(prec(5, "--force")),
    from: ($) =>
      seq(token(prec(5, "--from")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    global: (_) => token(prec(5, "--global")),
    id: ($) => seq(token(prec(5, "--id")), choice(token.immediate(" "), token.immediate("=")), $.identifier),
    if_exists: (_) => token(prec(5, "--if-exists")),
    interactive: (_) => choice(token(prec(5, "--interactive")), token(prec(5, "--interactive-keep"))),
    interval: ($) =>
      seq(token(prec(5, "--interval")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    keep_own: (_) => token(prec(5, "--keep-own")),
    keep_ts: (_) => token(prec(5, "--keep-ts")),
    load: ($) =>
      seq(
        token(prec(5, "--load")),
        choice(token.immediate(" "), token.immediate("=")),
        optional(seq(field("image", choice($.image_spec, $.string)), token.immediate("="))),
        field("target", choice($.target_ref, $.target_ref_with_build_args, $.string)),
      ),
    mount: ($) =>
      seq(token(prec(5, "--mount")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    network_none: (_) => token(prec(5, "--network=none")),
    no_cache: (_) => token(prec(5, "--no-cache")),
    oidc: ($) =>
      seq(token(prec(5, "--oidc")), choice(token.immediate(" "), token.immediate("=")), field("spec", $.string)),
    pass_args: (_) => token(prec(5, "--pass-args")),
    no_pipeline_cache: (_) => token(prec(5, "--no-pipeline-cache")),
    persist: (_) => token(prec(5, "--persist")),
    platform: ($) =>
      seq(token(prec(5, "--platform")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    privileged: (_) => token(prec(5, "--privileged")),
    pull: ($) =>
      seq(
        token(prec(5, "--pull")),
        choice(token.immediate(" "), token.immediate("=")),
        field("value", choice($.image_spec, $.string)),
      ),
    push: (_) => token(prec(5, "--push")),
    raw_output: (_) => token(prec(5, "--raw-output")),
    required: (_) => token(prec(5, "--required")),
    secret: ($) =>
      seq(
        token(prec(5, "--secret")),
        choice(token.immediate(" "), token.immediate("=")),
        choice(
          field("id", $.string),
          seq(field("var", choice($.variable, $.string)), token.immediate(prec(5, "=")), field("id", $.string)),
        ),
      ),
    sep: ($) =>
      seq(token(prec(5, "--sep")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    service: ($) =>
      seq(token(prec(5, "--service")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    retries: ($) =>
      seq(token(prec(5, "--retries")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    sharing: ($) => seq(token(prec(5, "--sharing")), choice(token.immediate(" "), token.immediate("=")), $.identifier),
    ssh: (_) => token(prec(5, "--ssh")),
    start_interval: ($) =>
      seq(token(prec(5, "--start-interval")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    start_period: ($) =>
      seq(token(prec(5, "--start-period")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    symlink_no_follow: (_) => token(prec(5, "--symlink-no-follow")),
    timeout: ($) =>
      seq(token(prec(5, "--timeout")), choice(token.immediate(" "), token.immediate("=")), field("value", $.string)),
    unknown_option: ($) =>
      seq(token(prec(3, /--[a-z0-9-]*/)), optional(seq(token.immediate("="), field("value", $.string)))),
    without_earthly_labels: (_) => token(prec(5, "--without-earthly-labels")),

    // string stuff
    _string_base: ($) =>
      seq(choice($._string_base_other, $._string_base_alpha, $._string_base_num), optional($._immediate_string_base)),
    // The lexer sees a \0 at the end of the file. The negated classes exclude
    // it, because a match there is a token of no width, which the parser can
    // shift forever.
    _string_base_other: (_) => /[^\x00"'\s\\\$()\[\]{}+,:@=a-zA-Z0-9_/.-]+/,
    _string_base_alpha: (_) => /[a-zA-Z_]+/,
    _string_base_num: (_) => /[0-9]+/,
    _immediate_string_base: ($) =>
      prec(
        2,
        repeat1(choice($._immediate_string_base_other, $._immediate_string_base_alpha, $._immediate_string_base_num)),
      ),
    // Its precedence is higher than the one of comment, so that a # right
    // after a word is part of the word. A comment starts after a space.
    _immediate_string_base_other: (_) => token.immediate(prec(11, /[^\x00"'\s\\\$()\[\]{}+,:@=a-zA-Z0-9_/.-]+/)),
    _immediate_string_base_alpha: (_) => token.immediate(/[a-zA-Z_]+/),
    _immediate_string_base_num: (_) => token.immediate(/[0-9]+/),
    double_quoted_string: ($) =>
      prec.dynamic(
        -1,
        seq(
          '"',
          repeat(
            choice(
              token.immediate(prec(15, /[^"\\\$\x00\r\n]+/)),
              $._double_quoted_eol,
              alias($._immediate_escape_sequence, $.escape_sequence),
              alias($._immediate_expansion, $.expansion),
            ),
          ),
          '"',
        ),
      ),
    _immediate_double_quoted_string: ($) =>
      prec(
        2,
        seq(
          token.immediate('"'),
          repeat(
            choice(
              token.immediate(prec(15, /[^"\\\$\x00\r\n]+/)),
              $._double_quoted_eol,
              alias($._immediate_escape_sequence, $.escape_sequence),
              alias($._immediate_expansion, $.expansion),
            ),
          ),
          token.immediate('"'),
        ),
      ),
    // Its precedence is higher than the one of comment, so that a line of the
    // string may start with a #. It excludes \0, which the lexer reads at the
    // end of the file.
    _single_quoted_content: (_) => token.immediate(prec(15, /[^'\\\x00\r\n]+/)),
    // Like in Earthly, a single-quoted string may span several lines.
    single_quoted_string: ($) =>
      prec.dynamic(
        -1,
        seq(
          "'",
          repeat(
            choice(
              $._single_quoted_content,
              $._single_quoted_eol,
              alias($._immediate_escape_sequence, $.escape_sequence),
            ),
          ),
          token.immediate("'"),
        ),
      ),
    _immediate_single_quoted_string: ($) =>
      prec(
        2,
        seq(
          token.immediate("'"),
          repeat(
            choice(
              $._single_quoted_content,
              $._single_quoted_eol,
              alias($._immediate_escape_sequence, $.escape_sequence),
            ),
          ),
          token.immediate("'"),
        ),
      ),
    unquoted_string: ($) =>
      prec.dynamic(
        -1,
        seq(
          choice($._string_base, $.expansion, $.escape_sequence, ...extra_tokens("$'\"")),
          repeat(
            choice(
              $._immediate_string_base,
              alias($._immediate_escape_sequence, $.escape_sequence),
              ...extra_immediate_tokens("$'\""),
              alias($._immediate_expansion, $.expansion),
            ),
          ),
        ),
      ),
    _immediate_unquoted_string: ($) =>
      prec(
        2,
        repeat1(
          choice(
            $._immediate_string_base,
            alias($._immediate_escape_sequence, $.escape_sequence),
            ...extra_immediate_tokens("$'\""),
            alias($._immediate_expansion, $.expansion),
          ),
        ),
      ),
    unquoted_string_with_spaces: ($) =>
      prec.dynamic(
        -1,
        seq(
          choice($._string_base, $.expansion, $.escape_sequence, ...extra_tokens("$'\"")),
          repeat(
            choice(
              $._immediate_string_base,
              alias($._immediate_escape_sequence, $.escape_sequence),
              ...extra_immediate_tokens("$'\""),
              token.immediate(/[ \t]+/),
              alias($._immediate_expansion, $.expansion),
            ),
          ),
        ),
      ),
    string_with_spaces: ($) =>
      prec.dynamic(
        -1,
        seq(
          choice(
            alias($.unquoted_string_with_spaces, $.unquoted_string),
            $.double_quoted_string,
            $.single_quoted_string,
          ),
          repeat(
            choice(
              alias($.unquoted_string_with_spaces, $.unquoted_string),
              $.double_quoted_string,
              $.single_quoted_string,
            ),
          ),
        ),
      ),
    // An unquoted part never follows another one: each unquoted part is as
    // long as possible, so that a string has a single tree.
    string: ($) =>
      prec.dynamic(
        -1,
        seq(
          choice(
            $.unquoted_string,
            seq(
              choice($.double_quoted_string, $.single_quoted_string),
              optional(alias($._immediate_unquoted_string, $.unquoted_string)),
            ),
          ),
          repeat(
            seq(
              choice(
                alias($._immediate_double_quoted_string, $.double_quoted_string),
                alias($._immediate_single_quoted_string, $.single_quoted_string),
              ),
              optional(alias($._immediate_unquoted_string, $.unquoted_string)),
            ),
          ),
        ),
      ),
    strings: ($) => repeat1($.string),

    // expansion/variable stuff
    // expansion: ($) => seq(token("$"), $.variable),
    expansion: ($) =>
      seq(
        "$",
        choice(
          alias($._immediate_variable, $.variable),
          seq(token.immediate("{"), alias($._immediate_variable, $.variable), "}"),
          seq(token.immediate("("), $.shell_fragment, token(prec(10, ")"))),
        ),
      ),
    _immediate_expansion: ($) =>
      seq(
        token.immediate("$"),
        choice(
          alias($._immediate_variable, $.variable),
          seq(token.immediate("{"), alias($._immediate_variable, $.variable), token.immediate("}")),
          seq(token.immediate("("), $.shell_fragment, token.immediate(")")),
        ),
      ),
    _immediate_variable: ($) =>
      prec.left(
        2,
        seq(
          $._immediate_string_base_alpha,
          repeat(choice($._immediate_string_base_alpha, $._immediate_string_base_num)),
        ),
      ),

    // extra tokens, eol, …
    _immediate_escape_sequence: (_) => /\\./,
    escape_sequence: (_) => /\\./,
    line_continuation: (_) => token(prec(10, /\\[ \t]*\r?\n/)),
    comment: (_) => token(prec(10, /#[^\r\n]*/)),
    line_continuation_comment: (_) => token(prec(10, /\\(\s*#.*\n)+/)),
  },
});
