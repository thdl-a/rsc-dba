# RSC Draft Board

Live draft board for RSC 3s: pick finder, trade check, GM picks, picks by tier, and total picks.

**Live site:** https://thdl-a.github.io/rsc-dba/

## How it works
- `index.html`: static page hosted on GitHub Pages. All views and Trade Check run in the browser.
- Google Apps Script (`Code.gs`): reads the Draft Board Analyzer Google Sheet and serves it as JSON (`?action=data`).
- Data is cached ~60 s and the page auto-refreshes every 2 minutes. Sheet edits appear without any change here.

## Updating
- Page changes: edit `index.html` in this repo.
- Script changes: paste into Apps Script, then Deploy > Manage deployments > New version.
