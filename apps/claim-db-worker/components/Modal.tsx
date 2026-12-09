import React, { useEffect } from "react";

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  maxWidth?: string;
}

const Modal = ({
  isOpen,
  onClose,
  title,
  children,
  maxWidth = "max-w-md",
}: ModalProps) => {
  // Escape closes the dialog wherever focus is, not only on the backdrop.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-end justify-center overflow-hidden bg-ink/40 backdrop-blur-sm sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
      onClick={onClose}
    >
      <div
        className={`max-h-[90dvh] w-full overflow-y-auto rounded-t-xl border border-border bg-white p-5 shadow-xl sm:mx-4 sm:rounded-xl sm:p-6 ${maxWidth}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between gap-4">
          <h2 id="modal-title" className="text-lg leading-7 font-medium">
            {title}
          </h2>
          <button
            type="button"
            aria-label="Close modal"
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-xl pointer-coarse:size-11 leading-none text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-ink"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
};

export default Modal;
