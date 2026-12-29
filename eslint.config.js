const js = require("@eslint/js");
const ts = require("typescript-eslint");
const hooks = require("eslint-plugin-react-hooks");

module.exports = ts.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/target/**"] },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    files: ["**/*.mjs"],
    rules: { "no-undef": "off" },
  },
  {
    files: ["**/*.tsx"],
    plugins: { "react-hooks": hooks },
    rules: hooks.configs.recommended.rules,
  },
);
