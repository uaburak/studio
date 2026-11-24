// `import("gsap/dist/gsap.min.js", { with: { type: "text" } })` (gsap-source.ts): the file as text.
declare module "gsap/dist/gsap.min.js" {
  const source: string;
  export default source;
}
