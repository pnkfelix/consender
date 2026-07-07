# Consender

Live at [pnkfx.org/consender](https://pnkfx.org/consender).

## Running locally

This is a [Vite](https://vite.dev) app, so it needs a dev server — opening
`index.html` directly (`file://`) won't work, because that file is a source
entry pointing at raw TypeScript.

```sh
npm install
npm run dev      # dev server at http://localhost:5173, with hot reload
```

To build and preview exactly what gets deployed:

```sh
npm run build
npm run preview
```
