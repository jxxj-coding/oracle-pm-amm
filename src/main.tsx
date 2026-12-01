import "./polyfills";
import "./index.css";

async function boot() {
  const { default: App } = await import("./App");
  const { createRoot } = await import("react-dom/client");
  createRoot(document.getElementById("root")!).render(<App />);
}

boot();
