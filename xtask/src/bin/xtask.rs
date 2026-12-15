use clap::{Args, Parser};
use xshell::{cmd, Shell};

/// Utility commands
#[derive(Parser, Debug)]
#[command(author, version, about, long_about)]
#[command(name = "cargo xtask")]
#[command(bin_name = "cargo xtask")]
enum Command {
    /// Bump the version, then tag and push the release
    Release(Release),
}

#[derive(Args, Debug)]
struct Release {
    /// The new version number
    version: String,
}

fn main() -> anyhow::Result<()> {
    let args = Command::parse();
    match args {
        Command::Release(args) => release(&args)?,
    };
    Ok(())
}

fn release(args: &Release) -> anyhow::Result<()> {
    let sh = Shell::new()?;
    let version = &args.version;

    // Work on the stable branch rather than on a detached HEAD, so that the
    // commit moves the branch.
    cmd!(sh, "git checkout stable").run()?;
    cmd!(sh, "git pull origin stable").run()?;

    // update the version in all the package files, and in the npm lock file
    cmd!(sh, "tree-sitter version {version}").run()?;
    cmd!(sh, "npm install --package-lock-only --ignore-scripts").run()?;

    // generate the parser and run tree-sitter tests
    cmd!(sh, "tree-sitter generate").run()?;
    cmd!(sh, "tree-sitter test").run()?;
    cmd!(sh, "./test/parse.sh").run()?;
    cmd!(sh, "cargo build").run()?;
    cmd!(sh, "cargo test").run()?;

    // commit, tag and push
    let message = format!("Bump version to {version}");
    cmd!(sh, "git commit -am {message}").run()?;
    cmd!(sh, "git tag -am {version} {version}").run()?;
    cmd!(sh, "git push origin stable {version}").run()?;
    eprintln!("Now wait for the release workflow to publish the packages");

    Ok(())
}
