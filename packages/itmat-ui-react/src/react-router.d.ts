import 'react-router';

// Providers uses BrowserRouter, whose navigate function returns synchronously.
declare module 'react-router' {
    interface NavigateFunction {
        (to: To, options?: NavigateOptions): void;
        (delta: number): void;
    }
}
