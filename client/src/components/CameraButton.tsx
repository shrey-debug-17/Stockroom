import { Camera } from "lucide-react";
import { useEffect, useRef, useState } from "react";

interface Props {
  label: string;
  className?: string;
  disabled?: boolean;
  onPhoto: (photo: File) => void;
}

/**
 * Phones and tablets open their own camera app, which focuses and exposes better than a web
 * page can. Computers ignore that request and would show a file picker, so they get a live
 * camera window here instead.
 */
export function CameraButton({ label, className = "button", disabled, onPhoto }: Props) {
  const native = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const start = () => {
    const touch = window.matchMedia("(pointer: coarse)").matches;
    // Browsers only offer the live camera on https or localhost.
    if (touch || !navigator.mediaDevices?.getUserMedia) native.current?.click();
    else setOpen(true);
  };
  return (
    <>
      <button type="button" className={className} disabled={disabled} onClick={start}>
        <Camera aria-hidden /> {label}
      </button>
      <input
        ref={native}
        type="file"
        hidden
        data-camera
        accept="image/jpeg,image/png,image/webp"
        capture="environment"
        onChange={(e) => {
          const photo = e.target.files?.[0];
          e.target.value = "";
          if (photo) onPhoto(photo);
        }}
      />
      {open && (
        <LiveCamera
          title={label}
          onClose={() => setOpen(false)}
          onPhoto={(photo) => {
            setOpen(false);
            onPhoto(photo);
          }}
        />
      )}
    </>
  );
}

function LiveCamera({ title, onClose, onPhoto }: { title: string; onClose: () => void; onPhoto: (photo: File) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState("");
  const [shot, setShot] = useState<{ file: File; url: string } | null>(null);

  useEffect(() => {
    dialog.current?.showModal();
    let stream: MediaStream | null = null;
    let closed = false;
    navigator.mediaDevices
      .getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } } })
      .then((s) => {
        stream = s;
        if (closed) s.getTracks().forEach((t) => t.stop());
        else if (video.current) video.current.srcObject = s;
      })
      .catch((error: DOMException) => {
        if (!closed) setProblem(explain(error.name));
      });
    return () => {
      closed = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  useEffect(() => () => void (shot && URL.revokeObjectURL(shot.url)), [shot]);

  const take = () => {
    const source = video.current;
    if (!source) return;
    const canvas = document.createElement("canvas");
    canvas.width = source.videoWidth;
    canvas.height = source.videoHeight;
    canvas.getContext("2d")?.drawImage(source, 0, 0);
    canvas.toBlob(
      (blob) => {
        if (!blob) return setProblem("The photo couldn't be taken. Close this and choose a file instead.");
        const file = new File([blob], `photo-${Date.now()}.jpg`, { type: "image/jpeg" });
        setShot({ file, url: URL.createObjectURL(blob) });
      },
      "image/jpeg",
      0.93,
    );
  };

  return (
    <dialog ref={dialog} className="camera" aria-label={title} onClose={onClose}>
      <h2>{title}</h2>
      {problem ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : (
        <div className="camera-view">
          {/* The video stays mounted behind the photo so "Take again" is instant. */}
          <video ref={video} autoPlay playsInline muted onLoadedData={() => setReady(true)} hidden={shot !== null} />
          {shot && <img src={shot.url} alt="The photo you just took" />}
        </div>
      )}
      {!problem && <p className="quiet">{shot ? "Check that the text is sharp enough to read." : ready ? "Fill the frame and keep it flat and steady." : "Starting the camera…"}</p>}
      <div className="actions">
        {shot ? (
          <>
            <button type="button" className="button button-main" onClick={() => onPhoto(shot.file)}>
              Use photo
            </button>
            <button type="button" className="button" onClick={() => setShot(null)}>
              Take again
            </button>
          </>
        ) : (
          !problem && (
            <button type="button" className="button button-main" disabled={!ready} onClick={take}>
              Take photo
            </button>
          )
        )}
        <button type="button" className="button" onClick={() => dialog.current?.close()}>
          {problem ? "Close" : "Cancel"}
        </button>
      </div>
    </dialog>
  );
}

export function explain(name: string): string {
  if (name === "NotAllowedError") return "The camera is blocked for this site. Allow it in your browser's site settings, or choose a file instead.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No camera was found on this device. Choose a file instead.";
  if (name === "NotReadableError") return "Another app is using the camera. Close it and try again, or choose a file instead.";
  return "The camera couldn't start. Choose a file instead.";
}
