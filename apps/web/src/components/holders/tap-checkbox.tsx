import type { Ref } from 'react';

/**
 * A checkbox whose hit area is a 44x44 px label below the md breakpoint, where holder rows become cards (T-089).
 * The label sits alone in the corner of the card, so nothing overlaps it. From md up it is the plain checkbox.
 */
export function TapCheckbox(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <label className="flex h-11 w-11 cursor-pointer items-center justify-center md:inline-flex md:h-auto md:w-auto">
      <input
        ref={props.inputRef}
        type="checkbox"
        aria-label={props.label}
        checked={props.checked}
        disabled={props.disabled}
        onChange={props.onChange}
        className="h-5 w-5 cursor-pointer md:h-4 md:w-4"
      />
    </label>
  );
}
