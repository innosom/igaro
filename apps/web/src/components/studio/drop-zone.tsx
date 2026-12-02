'use client';

import { useId, useState } from 'react';

/**
 * Drag-and-drop file target that is also a normal file button: the real `<input type="file">` is inside the label, so
 * keyboard and screen reader users get the native control. `accept` is only a hint for the picker; the caller checks the
 * file and the API decides from the file's bytes.
 */
export function DropZone(props: {
  label: string;
  accept: string;
  types: string;
  disabled?: boolean;
  busy?: boolean;
  onFile: (f: File) => void;
}) {
  const id = useId();
  const [over, setOver] = useState(false);
  return (
    <div className="mb-4">
      <label
        htmlFor={id}
        onDragOver={(e) => {
          if (props.disabled) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const f = e.dataTransfer.files?.[0];
          if (f && !props.disabled) props.onFile(f);
        }}
        className={`block cursor-pointer rounded-md border-2 border-dashed px-4 py-5 text-center text-sm text-ink focus-within:outline focus-within:outline-4 focus-within:outline-offset-2 focus-within:outline-focus ${
          over ? 'border-focus bg-subtle' : 'border-line-strong bg-panel'
        } ${props.disabled ? 'opacity-60' : ''}`}
      >
        <span className="block font-semibold">{props.busy ? 'Uploading...' : props.label}</span>
        <span className="mt-1 block text-muted">Drop a file here or choose one. Accepted: {props.types}. Up to 10 MB.</span>
        <input
          id={id}
          type="file"
          accept={props.accept}
          disabled={props.disabled}
          className="sr-only"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) props.onFile(f);
          }}
        />
      </label>
    </div>
  );
}
