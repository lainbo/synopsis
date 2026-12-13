import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import exampleConfig from "./cloudflare.config.example.ts";

// example 模式用公开模板构建，供测试和 CI 使用，不读取私有配置中的值。
export default defineConfig(({ mode }) => ({
  plugins: [cloudflare(mode === "example" ? { config: () => exampleConfig } : {})]
}));
