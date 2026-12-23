// Vite `?raw` imports (file contents as a string), used by the docs coverage test.
declare module '*?raw' {
  const source: string;
  export default source;
}
