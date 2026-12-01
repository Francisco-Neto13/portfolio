"use client";

import { useEffect, useRef } from "react";
import { readResolvedTheme, subscribeToResolvedTheme, type ResolvedTheme } from "@/components/portfolio/lib/theme";

/**
 * Frames renderizados no Blender (scripts/blender/hero_scene.py, render final: 1600x900, WebP).
 * Uma sequência por tema: à noite as luzes acendem; de dia a persiana abre. Mesma câmera nas duas.
 */
const FRAMES = 240;
const frameSrc = (theme: ResolvedTheme, i: number) => `/hero-frames/${theme}/frame_${String(i + 1).padStart(4, "0")}.webp`;

/** Frames 1-30: a entrada, que toca sozinha no carregamento. */
const INTRO_FRAMES = 30;
const INTRO_FPS = 15;
const SCROLL_FIRST = INTRO_FRAMES - 1; // índice do frame 30: onde a rolagem começa

/**
 * Frames 31-240 seguem a rolagem e terminam em SCROLL_END (a tela do monitor cheia).
 * De SCROLL_END a BLACK_END (uns 12svh) a imagem se apaga no fundo; aí a próxima seção começa a subir por cima
 * do palco. O trecho fixo do hero tem 660svh (760svh em styles/motion.css menos a tela), e a
 * sobreposição de 30svh está em Hero.tsx: 1 - 30 / 660 ≈ 0,955.
 */
const SCROLL_END = 0.937;
const BLACK_END = 0.955;

/**
 * Paradas: os planos da câmera em scripts/blender/hero_scene.py (frame, base 1). Em cada uma, a
 * rolagem continua por HOLD do trecho (uns 5 cliques da roda, meio segundo rolando num ritmo
 * comum) e a câmera fica parada no plano.
 */
const STOPS = [70, 100, 142, 190]; // a luminária acesa, o teclado, o vidro do PC, o monitor inteiro
const HOLD = 0.08;

/**
 * Folga no fim: a câmera chega à tela cheia antes de SCROLL_END e fica nela por END_HOLD. Quem rola
 * rápido e deixou a câmera para trás ganha esse trecho para ela terminar o mergulho.
 */
const END_HOLD = 0.04;

/** Pontos (p, frame) da rolagem: anda entre as paradas, proporcional aos frames de cada trecho. */
const PATH = (() => {
  const moving = SCROLL_END - END_HOLD - HOLD * STOPS.length;
  const total = FRAMES - 1 - SCROLL_FIRST;
  const points: Array<[number, number]> = [[0, SCROLL_FIRST]];
  let p = 0;
  let from = SCROLL_FIRST;
  for (const stop of STOPS) {
    p += ((stop - 1 - from) / total) * moving;
    points.push([p, stop - 1]);
    p += HOLD;
    points.push([p, stop - 1]);
    from = stop - 1;
  }
  points.push([SCROLL_END - END_HOLD, FRAMES - 1], [SCROLL_END, FRAMES - 1]);
  return points;
})();

const frameAt = (p: number) => {
  for (let i = 1; i < PATH.length; i++) {
    const [p1, f1] = PATH[i];
    const [p0, f0] = PATH[i - 1];
    if (p <= p1) return p1 === p0 ? f1 : f0 + ((p - p0) / (p1 - p0)) * (f1 - f0);
  }
  return FRAMES - 1;
};

/**
 * A rolagem só define o destino; a câmera anda até ele no próprio ritmo, por tempo e não por quadro
 * de tela (antes, num monitor de 165 Hz ela corria quase 3 vezes mais). Avança uma fração da
 * distância (EASE a cada 1/60 s) e nunca mais que MAX_FPS frames por segundo: rolando rápido ou
 * segurando a seta, ela passa por todos os planos em ritmo de vídeo, em vez de saltar.
 */
const EASE = 0.12;
const MAX_FPS = 36;

/**
 * Atraso: a partir de CATCH_UP frames atrás do destino, o limite cresce na mesma proporção (o dobro
 * de atraso, o dobro de velocidade). No ritmo comum nada muda; rolando rápido, a câmera não fica
 * para trás a ponto de a página chegar ao fim antes dela.
 */
const CATCH_UP = 24;

/** Na reta final (a partir da folga), se a câmera ainda estiver atrás, ela termina o mergulho nessa velocidade. */
const FINISH_FPS = 240;

/**
 * A cena 3D do hero: uma sequência de imagens desenhada num canvas.
 * Não escuta a rolagem: segue o `--p` que lib/Effects.tsx já escreve no [data-track].
 * Publica `--scene` no palco (0 a 1: o frame que está na tela, de 30 a 240), e o texto do hero
 * acompanha a câmera por ele, não a rolagem.
 * Baixa só a sequência do tema ativo; a do outro tema só se a pessoa trocar de tema.
 * Com movimento reduzido, mostra só o fim da entrada (a cena acesa), parada.
 */
export function HeroFrames() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const track = canvas?.closest<HTMLElement>("[data-track]");
    const stage = canvas?.closest<HTMLElement>(".hero-stage");
    const context = canvas?.getContext("2d");
    if (!canvas || !track || !stage || !context) return;
    const final = track.querySelector<HTMLElement>(".hero-final");

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const sets: Partial<Record<ResolvedTheme, HTMLImageElement[]>> = {};
    let theme = readResolvedTheme();
    let current = reduced ? SCROLL_FIRST : 0; // o frame que a câmera está mostrando
    let target = current; // o frame que a rolagem pede
    let drawn = -1;
    let drawnTheme: ResolvedTheme | null = null;
    let introLoaded = 0;
    let introStart = 0;
    let introDone = reduced;
    let introRaf = 0;
    let walkRaf = 0;
    let position = current; // posição fracionária da câmera: o frame na tela é o arredondamento
    let lastTick = 0;
    let lastP = 0;

    const show = (index: number) => {
      const images = sets[theme] ?? [];
      // Se o frame ainda não chegou, mostra o carregado mais próximo antes dele.
      let i = index;
      while (i >= 0 && !(images[i]?.complete && images[i].naturalWidth)) i--;
      if (i < 0 || (i === drawn && drawnTheme === theme)) return;
      drawn = i;
      drawnTheme = theme;
      const image = images[i];
      // Cobre o palco inteiro, como object-fit: cover.
      const scale = Math.max(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
      const width = image.naturalWidth * scale;
      const height = image.naturalHeight * scale;
      context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);

      const scene = Math.min(1, Math.max(0, (i - SCROLL_FIRST) / (FRAMES - 1 - SCROLL_FIRST)));
      stage.style.setProperty("--scene", scene.toFixed(4));
      // O segundo texto só aceita clique enquanto está visível (o tempo dele está em Hero.tsx).
      if (final) final.style.pointerEvents = Number.parseFloat(getComputedStyle(final).opacity) > 0.5 ? "auto" : "none";
    };

    const walk = (now: number) => {
      walkRaf = 0;
      const seconds = lastTick ? Math.min(0.1, (now - lastTick) / 1000) : 1 / 60;
      lastTick = now;
      const distance = target - position;
      if (Math.abs(distance) < 0.5) {
        position = target;
        lastTick = 0;
        if (current !== target) show((current = target));
        return;
      }
      const eased = distance * (1 - Math.pow(1 - EASE, seconds * 60));
      // Sem isso, a imagem se apagava com a câmera no meio do mergulho e o site aparecia cortado.
      const finishing = lastP >= SCROLL_END - END_HOLD;
      const fps = finishing ? FINISH_FPS : MAX_FPS * Math.max(1, Math.abs(distance) / CATCH_UP);
      const limit = fps * seconds;
      position += Math.sign(distance) * Math.min(limit, Math.max(Math.abs(eased), Math.min(limit, 0.6)));
      current = Math.round(position);
      show(current);
      walkRaf = window.requestAnimationFrame(walk);
    };

    const startWalk = () => {
      if (!introDone || walkRaf || current === target) return;
      position = current;
      lastTick = 0;
      walkRaf = window.requestAnimationFrame(walk);
    };

    const resize = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(canvas.clientWidth * ratio);
      canvas.height = Math.round(canvas.clientHeight * ratio);
      // Mudar o tamanho limpa o canvas.
      drawn = -1;
      show(current);
    };

    const sync = () => {
      const p = Number.parseFloat(track.style.getPropertyValue("--p")) || 0;
      lastP = p;
      target = Math.round(frameAt(p));
      // Quem rola durante a entrada assume o controle: a câmera sai de onde a entrada parou.
      if (!introDone && p > 0) {
        introDone = true;
        window.cancelAnimationFrame(introRaf);
      }
      startWalk();
      // Depois do mergulho o hero vai para trás, e a próxima seção sobe por cima do palco.
      // Antes disso fica na ordem normal: atrás do <main>, os botões do hero não receberiam clique.
      const layer = p > SCROLL_END ? "-1" : "";
      if (track.style.zIndex !== layer) track.style.zIndex = layer;
    };

    const playIntro = (now: number) => {
      if (introDone) return;
      introStart ||= now;
      current = Math.min(SCROLL_FIRST, Math.floor(((now - introStart) / 1000) * INTRO_FPS));
      show(current);
      if (current === SCROLL_FIRST) {
        introDone = true;
        startWalk();
      } else introRaf = window.requestAnimationFrame(playIntro);
    };

    /** Baixa a sequência de um tema, começando pelo frame que está na tela. */
    const loadSet = (set: ResolvedTheme) => {
      if (sets[set]) return;
      const images: HTMLImageElement[] = [];
      sets[set] = images;
      const isFirst = Object.keys(sets).length === 1;
      const load = (i: number) => {
        const image = new Image();
        image.decoding = "async";
        image.onload = () => {
          // Um frame que chega atrasado substitui o mais próximo que estava na tela no lugar dele.
          if (set === theme && i <= current) show(current);
          // A entrada só começa com os 30 frames dela na mão: sem isso, ela pularia quadros.
          if (isFirst && i < INTRO_FRAMES && ++introLoaded === INTRO_FRAMES && !introDone) {
            introRaf = window.requestAnimationFrame(playIntro);
          }
        };
        image.src = frameSrc(set, i);
        images[i] = image;
      };
      if (reduced) return load(SCROLL_FIRST);
      // Na troca de tema, o frame atual e os vizinhos chegam primeiro.
      const order = Array.from({ length: FRAMES }, (_, i) => i);
      if (!isFirst) order.sort((a, b) => Math.abs(a - current) - Math.abs(b - current));
      for (const i of order) load(i);
    };
    loadSet(theme);

    // A lâmpada do topo troca o tema: a cena troca de sequência no mesmo frame.
    const unsubscribe = subscribeToResolvedTheme(() => {
      const next = readResolvedTheme();
      if (next === theme) return;
      theme = next;
      loadSet(theme);
      show(current);
    });

    const resizer = new ResizeObserver(resize);
    resizer.observe(canvas);
    const observer = new MutationObserver(sync);
    if (!reduced) observer.observe(track, { attributes: true, attributeFilter: ["style"] });
    sync();

    return () => {
      window.cancelAnimationFrame(introRaf);
      window.cancelAnimationFrame(walkRaf);
      unsubscribe();
      resizer.disconnect();
      observer.disconnect();
      for (const images of Object.values(sets)) for (const image of images ?? []) image.onload = null;
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 -z-10"
      // Fundo próprio: o hero é transparente, e o palco fica na cor do fundo enquanto carrega e
      // depois do mergulho.
      style={{ background: "var(--color-bg)" }}
    >
      <canvas
        ref={canvasRef}
        className="block h-full w-full"
        // Depois do mergulho, a imagem se apaga no fundo antes de a próxima seção subir.
        style={{ opacity: `calc(1 - clamp(0, (var(--p, 0) - ${SCROLL_END}) / ${(BLACK_END - SCROLL_END).toFixed(3)}, 1))` }}
      />
      {/* Bordas até o fundo do site, no tema ativo. */}
      <div
        className="absolute inset-0"
        style={{
          background:
            "linear-gradient(to right, var(--color-bg) 0%, transparent 10%, transparent 90%, var(--color-bg) 100%), linear-gradient(to bottom, var(--color-bg) 0%, transparent 14%, transparent 84%, var(--color-bg) 100%)"
        }}
      />
    </div>
  );
}
