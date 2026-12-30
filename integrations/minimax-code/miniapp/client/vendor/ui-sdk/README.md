# UI SDK browser build

`browser/` is the `browser/` folder of [@ui-sdk/web](https://www.npmjs.com/package/@ui-sdk/web) 0.1.0-beta.26, copied unchanged as the package's installation guide describes for self-hosting. Its code includes [@ui-sdk/core](https://www.npmjs.com/package/@ui-sdk/core) 0.1.0-beta.26. Both are by Vercel, Inc., from [vercel-labs/ui](https://github.com/vercel-labs/ui).

## Licence

These files are licensed under the Apache License, Version 2.0. `LICENSE` is the package's own licence text, copied unchanged: Copyright 2026 Vercel, Inc. Neither package ships a NOTICE file. The MIT licence of the pawmusic plug-in does not cover `browser/` or `LICENSE`; it covers only this README and `provenance.json`.

## Use

Studio serves this folder at `/vendor/ui-sdk/` with no install, build or network access. Import each component entry you need from a client module:

```js
import './vendor/ui-sdk/browser/web/segmented-control.js';
```

The entry registers its own `ui-*` tags and loads only its chunks from `browser/web/chunks/`. Nothing registers globally: the dashboard loads neither the `browser/web.js` autoloader nor `browser/web.css`. A feature that wants the default look links `browser/web.css` itself. The API docs are in the package's `docs/` folder for this version.

## Provenance

`provenance.json` records both npm tarballs (URL, sha512 integrity, SHA-256), the SHA-256 of `LICENSE` and of every file under `browser/`. `tests/ui-sdk-vendor.test.mjs` checks the folder against it offline, follows every import, and fetches the entries through Studio.

To check against the registry, compare a fresh tarball with the record, then the files:

```sh
npm pack @ui-sdk/web@0.1.0-beta.26 @ui-sdk/core@0.1.0-beta.26 --pack-destination <scratch>
sha256sum <scratch>/*.tgz
tar -xzf <scratch>/ui-sdk-web-0.1.0-beta.26.tgz -C <scratch>
diff -r <scratch>/package/browser browser && cmp <scratch>/package/LICENSE LICENSE
```

## Updating

Replace `browser/` and `LICENSE` as a whole from one release, change both pins in the plug-in's `package.json` and regenerate `provenance.json`. Never edit a file in `browser/`. Read the new release's licence before copying it.
