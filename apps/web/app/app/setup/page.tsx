import { redirect } from 'next/navigation';

/** Setup was its own tab; each mode now starts from the New menu on the Agentic terminal. Old links land there. */
export default function Setup() {
  redirect('/app');
}
