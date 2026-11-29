# Code vs docs conflicts (for the developer; deleted before the final commit)

- Exit code 3 wording: README table says "`sync` needed"; the CLI prints "exit 3 (sync required)" (`packages/cli`, check output). The site uses the README wording in `EXIT_CODES` and shows the CLI output verbatim in terminal samples, so both phrasings appear on the home page.
