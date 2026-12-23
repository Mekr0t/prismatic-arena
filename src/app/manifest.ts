import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Prismatic Arena',
    short_name: 'Prismatic',
    description: 'Teamfight Tactics stats',
    start_url: '/',
    display: 'standalone',
    background_color: '#1A1815',
    theme_color: '#1A1815',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
