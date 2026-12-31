import { createRoot } from "react-dom/client"
import App from "./App"
import { StoreProvider } from "./store"
import "./globals.css"

const root = document.getElementById("root")
if (root)
  createRoot(root).render(
    <StoreProvider>
      <App />
    </StoreProvider>,
  )
