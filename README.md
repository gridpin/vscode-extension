# GridPin Offline Geocoder for VS Code

**Countries:** Australia, Belgium, Brazil, Canada, Czechia, France, Germany, Italy, Mexico, Netherlands, New Zealand, Poland, Portugal, Serbia, Spain, United States. For addresses in other countries there are no answers.

Turn addresses into coordinates inside the editor: select an address, or pick the address column of a CSV file. GridPin reads one downloadable file per country on your machine, so there is no API key, no rate limit, and your addresses are not sent to a geocoding service.

## Commands

Open the Command Palette and type `GridPin`:

- **GridPin: Geocode selection.** Each selected line is one address. One line shows `lat, lon — address (precision)` with **Insert** and **Copy**. Several lines open a new CSV with `query, lat, lon, precision, label, weak`. Also in the editor's context menu.
- **GridPin: Add coordinates to a CSV address column.** Choose the column with the full address. Four columns are added at the end of every row: `gp_lat`, `gp_lon`, `gp_precision`, `gp_weak`. The rest of each row is left as it was, and one undo removes the change. Comma, semicolon and tab files are read; quoted cells may hold commas and line breaks.
- **GridPin: Download a country.** Downloads one country file and checks it against the SHA-256 of the release. The first geocoding command offers this when no file is there yet.

## How to read an answer

- `precision` is `house`, `interp` (a point along the street between known house numbers), `street` or `city`.
- `weak: true` means the answer needs a check before you use it, for example a street of the same name in another town. The extension shows it as a warning, never as a plain point.
- An empty answer means the address was not found in the chosen country's file. GridPin does not guess a point in that case.

## What it downloads and sends

- **Downloads:** only when you run **Download a country** or accept the offer: one file from `dl.gridpin.dev`, from 29 MB to about 1.5 GB. It is kept in the extension's storage folder. If the GridPin command-line tool already downloaded the same file (`~/.cache/gridpin`, or `GRIDPIN_HOME`), that file is used instead.
- **Sends:** nothing. No telemetry, no account. Geocoding runs in the editor's own process with the GridPin engine compiled to WebAssembly.
- **Memory:** the country file is held in memory while you geocode, so the extension needs about as much free memory as the file's size. It asks before downloading a file over 600 MB (setting `gridpin.largeSheetWarningMB`).
- **Speed:** the extension geocodes on one processor core, in slices that keep the editor responsive, and a long run can be cancelled. For tables of many thousands of rows, the command-line tool (`gridpin batch`) uses all cores and is faster.

## Settings

- `gridpin.country`: the country code to geocode with (`fr`, `us`, `br`, …). Set by the commands.
- `gridpin.downloadBaseUrl`: where country files come from. Every file is checked against the release's SHA-256 whatever this address is.
- `gridpin.largeSheetWarningMB`: ask before downloading a file larger than this.

## Also from GridPin

The command-line tool, a local server, Python and Node packages, and an MCP server for AI assistants: https://gridpin.dev/from/vscode/docs. Questions and bug reports: contact@gridpin.dev.

## Licence

The extension and the engine are Apache-2.0. Country files are built from open data under their own terms: https://github.com/gridpin/gridpin/blob/main/ATTRIBUTIONS.md
