import type { ReactNode } from 'react';
import { Header } from '../components/header';
import './globals.css';

export const metadata = { title: 'NEXUS Errors', description: 'Production error intelligence' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Header />
        <main>{children}</main>
      </body>
    </html>
  );
}
