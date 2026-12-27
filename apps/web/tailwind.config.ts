import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        studio: {
          bg: "#0e0f12",
          panel: "#14161b",
          surface: "#1a1d24",
          border: "#252934",
          accent: "#38bdf8",
          amber: "#f59e0b",
          emerald: "#10b981",
          rose: "#f43f5e",
        },
        daw: {
          bg: "#0e0f12",
          rail: "#111317",
          surface: "#14161b",
          panel: "#181b21",
          elevated: "#1e2129",
          border: "#252934",
        },
      },
    },
  },
  plugins: [],
};

export default config;
