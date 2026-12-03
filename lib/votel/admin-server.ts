// Read-only Votel client for the admin screen. The dashboards app NEVER writes to Votel.
import { VotelClient } from './client.ts';
export function createReadOnlyVotelClient(): VotelClient {
  const apiKey = process.env.VOTEL_API_KEY;
  if (!apiKey) throw new Error('VOTEL_API_KEY is not set');
  return new VotelClient({ apiKey, baseUrl: process.env.VOTEL_API_BASE, writesEnabled: false });
}
