'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const LINKS = [
  ['/admin', 'Overview'],
  ['/admin/jobs', 'Jobs & queues'],
  ['/admin/crawl', 'Crawl health'],
  ['/admin/settings', 'Crawler settings'],
  ['/admin/patches', 'Patches'],
  ['/admin/inspector', 'Inspector'],
] as const;

export function AdminNav() {
  const path = usePathname();
  return (
    <nav className="admin-bar-nav" aria-label="Admin">
      {LINKS.map(([href, label]) => (
        <Link key={href} href={href} aria-current={path === href ? 'page' : undefined}>
          {label}
        </Link>
      ))}
    </nav>
  );
}
