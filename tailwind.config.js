/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./public/**/*.{html,js}"],
  theme: {
    extend: {},
  },
  plugins: [require("daisyui")],
  daisyui: {
    // Only the two themes the site toggles between (see public/app.js
    // resolveThemeName); keeps the compiled CSS lean.
    themes: ["winter", "night"],
  },
};
