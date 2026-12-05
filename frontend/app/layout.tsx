export const metadata = { title: 'Webhook Operations' };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', background: '#0f1115', color: '#e6e6e6' }}>
        {children}
      </body>
    </html>
  );
}
