// Client code the thread-search eval imports checks this browser global; the DOM types would
// conflict with the server's Node ones.
declare var location: { readonly protocol: string } | undefined;
