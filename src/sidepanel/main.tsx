import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../index.css';
import SidePanelApp from './SidePanelApp';

createRoot(document.getElementById('sidepanel-root')!).render(
  <StrictMode>
    <div className="h-screen w-full">
      <SidePanelApp />
    </div>
  </StrictMode>
);
