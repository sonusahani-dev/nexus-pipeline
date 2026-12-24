import Link from 'next/link';

export default function NotFound() {
  return (
    <>
      <h1>Not found</h1>
      <div className="error" role="alert">This page or resource does not exist, or you do not have access to it.</div>
      <p><Link href="/">Back to start</Link></p>
    </>
  );
}
