import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';
import { localUrl } from './lib/base';

const rootElement = document.getElementById('root');
if (!rootElement) {
    throw new Error('missing #root element');
}
createRoot(rootElement).render(
    <StrictMode>
        <App />
    </StrictMode>,
);

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register(localUrl('sw.js')).catch((err: unknown) => {
            if (err instanceof Error) {
                console.error('service worker registration failed:', err.message);
            }
        });
    });
}
