/* `next/head` for a Next.js library inside a converted app. React 19
 * hoists `<title>`, `<meta>` and `<link>` into the document head from
 * wherever they render, which is what Next's `<Head>` did, so its
 * children render in place. (The app's own `<Head>` is unwrapped by the
 * converter instead.) */

import type { ReactNode } from 'react';

const Head = ({ children }: { children?: ReactNode }) => <>{children}</>;

export default Head;
