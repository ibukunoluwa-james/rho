export default function Loading() {
  return (
    <div role="status" className="min-h-[60vh]">
      <span className="sr-only">Loading</span>
      <div aria-hidden="true" className="busy-dot space-y-4">
        <div className="h-9 w-56 rounded bg-line" />
        <div className="h-5 w-80 max-w-full rounded bg-line" />
        <div className="mt-8 h-64 rounded-room bg-line" />
      </div>
    </div>
  );
}
