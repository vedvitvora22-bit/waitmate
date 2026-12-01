// Tailwind CSS runtime configuration.
// Must be set before the Tailwind CDN script initializes. External so CSP
// does not require 'unsafe-inline'.
tailwind.config = {
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        brand: {
          50: '#fff7ed',
          100: '#ffedd5',
          200: '#fed7aa',
          500: '#f97316',
          600: '#ea580c',
          700: '#c2410c',
          900: '#7c2d12',
        },
        slate: {
          850: '#151f32',
          950: '#090d16',
        }
      }
    }
  }
};
