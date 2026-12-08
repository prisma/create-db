import { Check, Info, X } from "lucide-react";
import { toast } from "react-hot-toast";

type ToastType = "success" | "error" | "info" | "loading";

// Quiet toasts in the white material of the hero's command pill: a small
// white pill with a hairline edge and a barely-there shadow, ink text, and
// the state carried by a small plain mark (cyan check, red cross, muted
// info) rather than a filled disc or a coloured border.
const toastStyle = {
  background: "#ffffff",
  color: "#151515",
  border: "1px solid rgba(21, 21, 21, 0.08)",
  borderRadius: "9999px",
  fontSize: "14px",
  fontWeight: "500",
  lineHeight: "20px",
  padding: "8px 16px 8px 12px",
  boxShadow: "0 1px 2px rgba(21, 21, 21, 0.06), 0 6px 16px -8px rgba(21, 21, 21, 0.14)",
};

const icons = {
  success: <Check className="size-4 shrink-0 text-prism-cyan-600" strokeWidth={2.5} aria-hidden />,
  error: <X className="size-4 shrink-0 text-prism-red-600" strokeWidth={2.5} aria-hidden />,
  info: <Info className="size-4 shrink-0 text-muted-foreground" aria-hidden />,
};

export const customToast = (type: ToastType, message: string): string => {
  switch (type) {
    case "success":
      return toast.success(message, { style: toastStyle, icon: icons.success });
    case "error":
      return toast.error(message, { style: toastStyle, icon: icons.error });
    case "loading":
      return toast.loading(message, {
        style: toastStyle,
        // the default spinner, in muted ink on a hairline track
        iconTheme: { primary: "#646567", secondary: "rgba(21, 21, 21, 0.08)" },
        duration: Infinity,
      });
    case "info":
    default:
      return toast(message, { style: toastStyle, icon: icons.info });
  }
};
