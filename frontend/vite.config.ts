import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Backend API: VITE_API_URL when set (direct), otherwise the dev proxy to
// the Mandate API on :3001 (`just backend`).
const apiUrl = process.env.VITE_API_URL;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: apiUrl
      ? undefined
      : {
          "/api": { target: "http://localhost:3001", changeOrigin: true },
        },
  },
});
