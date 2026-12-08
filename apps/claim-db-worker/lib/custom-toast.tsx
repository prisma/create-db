import { Info } from "lucide-react";
import { toast } from "react-hot-toast";

type ToastType = "success" | "error" | "info" | "loading";

// Toasts in the same material as the hero's solid ink button
// (components/brand/SolidButton.tsx): a small near-black pill with a slight
// top-to-bottom falloff, a hairline darker edge, a 1px highlight along the
// top inside edge and a soft shadow, with white text. The state lives only
// in the icon's colour: cyan success, red error, yellow while working.
const toastStyle = {
  background: "linear-gradient(180deg, #2a2a2a 0%, #151515 100%)",
  color: "#ffffff",
  border: "1px solid #000000",
  borderRadius: "9999px",
  fontSize: "14px",
  fontWeight: "500",
  lineHeight: "20px",
  padding: "10px 18px 10px 14px",
  boxShadow:
    "inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 1px 2px rgba(21, 21, 21, 0.24), 0 12px 28px -10px rgba(21, 21, 21, 0.45)",
};

// react-hot-toast draws the success and error marks in `secondary` on a
// `primary` disc; the secondary is the pill's ink so the mark reads as cut out.
const iconThemes = {
  success: { primary: "#01d7e4", secondary: "#151515" }, // prism-cyan-400
  error: { primary: "#f34a60", secondary: "#151515" }, // prism-red-500
  loading: { primary: "#f3c306", secondary: "rgba(255, 255, 255, 0.2)" }, // prism-yellow-300
};

export const customToast = (type: ToastType, message: string): string => {
  switch (type) {
    case "success":
      return toast.success(message, { style: toastStyle, iconTheme: iconThemes.success });
    case "error":
      return toast.error(message, { style: toastStyle, iconTheme: iconThemes.error });
    case "loading":
      return toast.loading(message, {
        style: toastStyle,
        iconTheme: iconThemes.loading,
        duration: Infinity,
      });
    case "info":
    default:
      return toast(message, {
        style: toastStyle,
        icon: <Info className="size-5 shrink-0 text-white/70" aria-hidden />,
      });
  }
};
