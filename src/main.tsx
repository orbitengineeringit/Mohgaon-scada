import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";

// Eagerly preload optimized logo mark into browser cache so login/logout transitions are instant
import orbitMark from '@/assets/orbit-mark.png';
const img = new Image();
img.src = orbitMark;

createRoot(document.getElementById("root")!).render(<App />);
