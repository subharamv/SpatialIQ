import * as THREE from 'three';
import { youtubeThumb, type Ad } from '../api';
import { disposeObject, labelSprite } from './common';

export const AD_COLOR = '#DB2777';

/** What the panel looks like; a panel is rebuilt only when this changes (so videos keep playing). */
export function adKey(a: Ad): string {
  return [a.kind, a.media_url, a.youtube_id, a.width_m, a.height_m, a.x, a.y, a.z, a.qx, a.qy, a.qz, a.qw, a.title, a.active].join('|');
}

export interface AdPanel {
  object: THREE.Group;
  /** Video ads: the element behind the texture (muted, looping). The caller decides when it plays. */
  video: HTMLVideoElement | null;
  dispose(): void;
}

/** Wall panel for an ad: dark frame, the picture / video / YouTube poster on its front face, optional title above.
 *  The front face is the mesh named "screen" (front side only, so rays from behind the wall miss it).
 *  "outline" is a hidden highlight frame the caller can show for the selected ad. */
export function adPanel(a: Ad, opts: { label?: boolean } = {}): AdPanel {
  const g = new THREE.Group();
  g.name = `ad:${a.id}`;
  g.userData = { kind: 'ad', id: a.id };
  const w = a.width_m;
  const h = a.height_m;
  const border = Math.min(0.04, Math.max(w, h) * 0.03);

  const frame = new THREE.Mesh(
    new THREE.PlaneGeometry(w + border * 2, h + border * 2),
    new THREE.MeshBasicMaterial({ color: '#0E0E11', side: THREE.DoubleSide, transparent: !a.active, opacity: a.active ? 1 : 0.4 }),
  );
  const screenMat = new THREE.MeshBasicMaterial({ color: '#27272A', toneMapped: false, transparent: !a.active, opacity: a.active ? 1 : 0.4 });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(w, h), screenMat);
  screen.name = 'screen';
  screen.position.z = 0.002;

  const outline = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.PlaneGeometry(w + border * 2 + 0.04, h + border * 2 + 0.04)),
    new THREE.LineBasicMaterial({ color: AD_COLOR }),
  );
  outline.name = 'outline';
  outline.position.z = 0.004;
  outline.visible = false;
  g.add(frame, screen, outline);

  const show = (tex: THREE.Texture) => {
    tex.colorSpace = THREE.SRGBColorSpace;
    screenMat.map = tex;
    screenMat.color.set('#ffffff');
    screenMat.needsUpdate = true;
  };

  let video: HTMLVideoElement | null = null;
  let disposed = false;
  if (a.kind === 'image' && a.media_url) {
    new THREE.TextureLoader().load(a.media_url, (tex) => (disposed ? tex.dispose() : show(tex)));
  } else if (a.kind === 'video' && a.media_url) {
    video = document.createElement('video');
    video.src = a.media_url;
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    show(new THREE.VideoTexture(video));
  } else if (a.kind === 'youtube' && a.youtube_id) {
    show(youtubePoster(a.youtube_id, a.title, () => disposed));
  }

  if (opts.label) {
    const label = labelSprite(`Ad · ${a.title}`, AD_COLOR, 0.14);
    label.position.y = h / 2 + border + 0.14;
    g.add(label);
  }
  g.position.set(a.x, a.y, a.z);
  g.quaternion.set(a.qx, a.qy, a.qz, a.qw);

  return {
    object: g,
    video,
    dispose() {
      disposed = true;
      if (video) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
      disposeObject(g);
    },
  };
}

/** YouTube poster: the video's thumbnail with a play button. Until (or if) the thumbnail loads, a dark card with the title. */
function youtubePoster(id: string, title: string, gone: () => boolean): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 360;
  const ctx = c.getContext('2d')!;
  const tex = new THREE.CanvasTexture(c);
  const playButton = () => {
    ctx.fillStyle = 'rgba(255, 0, 0, 0.92)';
    ctx.beginPath();
    ctx.roundRect(320 - 68, 180 - 48, 136, 96, 26);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(304, 152);
    ctx.lineTo(304, 208);
    ctx.lineTo(352, 180);
    ctx.closePath();
    ctx.fill();
  };
  ctx.fillStyle = '#18181B';
  ctx.fillRect(0, 0, 640, 360);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(title.length > 34 ? `${title.slice(0, 33)}…` : title, 320, 300, 600);
  playButton();

  // i.ytimg.com allows cross-origin reads; without CORS the image fails to load and the card stays.
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (gone()) return;
    // hqdefault is 4:3 with letterbox bars: crop to the 16:9 middle.
    const sh = img.width * (9 / 16);
    ctx.drawImage(img, 0, (img.height - sh) / 2, img.width, sh, 0, 0, 640, 360);
    playButton();
    tex.needsUpdate = true;
  };
  img.src = youtubeThumb(id);
  return tex;
}
