"use client";

import { useId, useState } from "react";
import { Icon } from "./ui";
import { addEmails } from "@/lib/emails";

interface TagInputProps {
  label: string;
  hint?: string;
  emails: string[];
  onChange: (emails: string[]) => void;
  placeholder?: string;
}

/** Email tags: Enter / comma / blur adds (format-validated), × or Backspace on an empty input removes. */
export function TagInput({ label, hint, emails, onChange, placeholder }: TagInputProps) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const commit = (text: string) => {
    if (!text.trim()) return;
    const { next, invalid } = addEmails(emails, text);
    onChange(next);
    if (invalid.length > 0) {
      // Keep the rejected text so it can be corrected.
      setDraft(invalid.join(", "));
      setError(`"${invalid[0]}" is not a valid email address.`);
    } else {
      setDraft("");
      setError(null);
    }
  };

  return (
    <div className="field-group">
      <label className="field-label" htmlFor={id}>
        {label}
        {hint ? <span className="field-label__hint"> · {hint}</span> : null}
      </label>
      <div className={`tag-field${error ? " tag-field--invalid" : ""}`}>
        {emails.map((email) => (
          <span key={email} className="email-pill">
            {email}
            <button type="button" className="email-pill__x" aria-label={`Remove ${email}`} onClick={() => onChange(emails.filter((e) => e !== email))}>
              <Icon name="x" size={12} strokeWidth={2.5} />
            </button>
          </span>
        ))}
        <input
          id={id}
          type="text"
          inputMode="email"
          autoComplete="off"
          className="tag-field__input"
          placeholder={emails.length === 0 ? placeholder : "Add email and press Enter"}
          value={draft}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(e) => {
            const v = e.target.value;
            if (v.endsWith(",")) commit(v.slice(0, -1));
            else {
              setDraft(v);
              if (error) setError(null);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit(draft);
            } else if (e.key === "Backspace" && draft === "" && emails.length > 0) {
              onChange(emails.slice(0, -1));
            }
          }}
          onBlur={() => commit(draft)}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text");
            if (/[,;\s]/.test(text.trim())) {
              e.preventDefault();
              commit(text);
            }
          }}
        />
      </div>
      {error ? (
        <p id={`${id}-error`} role="alert" className="field-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
