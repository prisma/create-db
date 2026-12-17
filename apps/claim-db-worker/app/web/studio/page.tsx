import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import StudioClient from './StudioClient';
import { studioConnectionString } from './connection';

export default async function StudioPage() {
  const cookieStore = await cookies();
  const dbInfoCookie = cookieStore.get('temp_db_info');

  if (!dbInfoCookie) {
    // Redirect to home or login page if no database info is found
    redirect('/');
  }

  // The direct string: Studio's backend refuses the Accelerate one.
  const connectionString = studioConnectionString(dbInfoCookie.value);

  if (!connectionString) {
    redirect('/');
  }

  return <StudioClient connectionString={connectionString} />;
}
