import { defineConfig, transformWithEsbuild, type Plugin } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

const INLINE_CSS_RE = /(const\s+css\s*=\s*)`([\s\S]*?)`/

function minifyInlineGuiCss(): Plugin {
  return {
    name: "minify-inline-gui-css",
    enforce: "pre",
    async transform(code, id) {
      if (!id.endsWith("/src/gui.tsx") && !id.endsWith("\\src\\gui.tsx")) return null
      const match = INLINE_CSS_RE.exec(code)
      if (!match || match[2].includes("${")) return null
      const { code: minified } = await transformWithEsbuild(match[2], "gui.css", {
        loader: "css",
        minify: true,
      })
      const replacement = `${match[1]}${JSON.stringify(minified.trim())}`
      return {
        code: code.slice(0, match.index) + replacement + code.slice(match.index + match[0].length),
        map: null,
      }
    },
  }
}

export default defineConfig({
  plugins: [minifyInlineGuiCss(), gui()],
})
