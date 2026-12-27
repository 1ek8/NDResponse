import { ChatPlaceholder } from './pages/ChatPlaceholder';
import { ConsolePlaceholder } from './pages/ConsolePlaceholder';

function currentPath(): string {
  return window.location.pathname;
}

export function App() {
  const pathname = currentPath();
  if (pathname === '/c' || pathname.startsWith('/c/')) {
    return <ChatPlaceholder token={pathname.slice(3)} />;
  }
  return <ConsolePlaceholder />;
}
