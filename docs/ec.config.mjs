import { defineEcConfig } from "@astrojs/starlight/expressive-code";
import { codeHeader } from "./src/code-header.ts";
import { basalt, bone } from "./src/code-themes.ts";

// In a file of its own, as the `<Code>` component needs it.
export default defineEcConfig({
  themes: [basalt, bone],
  plugins: [codeHeader()],
  styleOverrides: {
    borderRadius: "2px",
    borderColor: "var(--sl-color-hairline)",
    codeFontFamily: "var(--sl-font-mono)",
    codeFontSize: "0.8125rem",
    uiFontFamily: "var(--sl-font-mono)",
    uiFontSize: "0.75rem",
    // One header for every frame, the editor's and the terminal's alike: no tab, no window
    // dots, a hairline under it.
    frames: {
      shadowColor: "transparent",
      frameBoxShadowCssValue: "none",
      editorTabBarBackground: "var(--sl-color-gray-6)",
      editorTabBarBorderBottomColor: "var(--sl-color-hairline)",
      editorActiveTabBackground: "transparent",
      editorActiveTabForeground: "var(--sl-color-gray-3)",
      editorActiveTabBorderColor: "transparent",
      editorActiveTabIndicatorTopColor: "transparent",
      editorActiveTabIndicatorBottomColor: "transparent",
      editorTabBorderRadius: "0",
      editorTabsMarginInlineStart: "0",
      editorTabsMarginBlockStart: "0",
      terminalTitlebarBackground: "var(--sl-color-gray-6)",
      terminalTitlebarForeground: "var(--sl-color-gray-3)",
      terminalTitlebarBorderBottomColor: "var(--sl-color-hairline)",
      terminalTitlebarDotsOpacity: "0",
      inlineButtonBorderOpacity: "0",
    },
    // Marked lines in the brand's tint; inserted and deleted ones in the success and error
    // colours, the only meaning DESIGN.md gives green and red.
    textMarkers: {
      markBackground: "var(--sl-color-accent-low)",
      markBorderColor: "var(--sl-color-accent)",
      insBackground: "var(--sl-color-green-low)",
      insBorderColor: "var(--sl-color-green)",
      insDiffIndicatorColor: "var(--sl-color-green)",
      delBackground: "var(--sl-color-red-low)",
      delBorderColor: "var(--sl-color-red)",
      delDiffIndicatorColor: "var(--sl-color-red)",
      inlineMarkerBorderRadius: "2px",
    },
  },
});
