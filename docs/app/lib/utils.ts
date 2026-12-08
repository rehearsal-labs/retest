import type { ClassValue } from 'clsx';

import { clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// tailwind-merge only knows Tailwind's stock scales. A theme step it has not
// been told about (text-10) is filed as a text colour and silently dropped when
// a real colour follows it in the same cn() call. Every custom step added to
// packages/ui/app/assets/css/tailwind.css must be registered here as well.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['10', '11', '13', '15'],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
