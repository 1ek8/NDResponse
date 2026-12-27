import { ConsoleApp } from './console/ConsoleApp';
import { ChatPage } from './pages/ChatPage';
import { usePathname } from './router';

export function App() {
  const pathname = usePathname();
  if (pathname === '/c' || pathname.startsWith('/c/')) {
    let token = pathname.slice(3);
    try {
      token = decodeURIComponent(token);
    } catch {
      // keep raw token; the API will reject malformed tokens with 404
    }
    return <ChatPage token={token} />;
  }
  return <ConsoleApp />;
}
