# Agent Instructions

This project uses [Slint](https://slint.dev) for its user interface.
It started from the [slint-rust-template](https://github.com/slint-ui/slint-rust-template) template.
This file may be older than the code.
Where they disagree, trust the code, and update this file.

You will need the skill: `slint` for better coding.

## Build and Run

```sh
cargo build
cargo run
```

## Live Preview

While you work on the UI, build and run the application with live preview.
It compiles much faster, because the `.slint` files aren't compiled to native code.

```sh
SLINT_LIVE_PREVIEW=1 cargo run --features slint/live-preview
```

Use the same environment variable and feature with `cargo build` and `cargo check`.

The running application reloads the `.slint` files when you save them, with no rebuild or restart.
The state your code set, such as properties and models, stays in place.
Rebuild when you rename a property or callback that the code uses.
Use live preview only during development, and keep it out of the build files.

## Working on the UI

- Check `.slint` changes without a full build with `slint-viewer --check .`.
- Look at a render before you call UI work done:
  use the plugin's preview, or a screenshot of the live-preview application.
- When the UI changes visibly, update the screenshots in `README.md`.
- Format changed `.slint` files with `slint-lsp format -i <file>`.

## You can read the document first before touching the code, remember to update the document at ../docs when a change made
