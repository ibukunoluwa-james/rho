import { CopyLink } from "@/components/copy.tsx";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ADDRESS = /^(https?:\/\/\S+|www\.\S+|([\w-]+\.)+[a-z]{2,}\/\S+)$/i;

/** How to reach the organiser. They typed it freely: an email, a link, a username or a sentence. */
export function Contact({ value }: { value: string }) {
  if (EMAIL.test(value))
    return (
      <a className="link break-words" href={`mailto:${value}`} data-testid="contact">
        {value}
      </a>
    );
  if (ADDRESS.test(value))
    return (
      <a
        className="link break-words"
        href={/^https?:/i.test(value) ? value : `https://${value}`}
        target="_blank"
        rel="noreferrer nofollow"
        data-testid="contact"
      >
        {value}
      </a>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-testid="contact">
      <span className="break-words font-semibold text-ink">{value}</span>
      {!/\s/.test(value) && <CopyLink value={value} label="Copy" testId="copy-contact" />}
    </span>
  );
}
