import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Nexus AI Job Agent',
    short_name: 'Nexus',
    description: 'Din lokala AI-agent för jobbsökning och verifierade ansökningar.',
    start_url: '/autopilot',
    scope: '/',
    display: 'standalone',
    background_color: '#f8f9fa',
    theme_color: '#25313a',
    icons: [
      { src: '/nexus-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/nexus-512.png', sizes: '512x512', type: 'image/png' },
    ],
  };
}
