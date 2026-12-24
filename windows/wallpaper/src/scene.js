// 动态壁纸原型：复刻 pmndrs/examples 的 ssgi-spheres-with-rapier-physics，改用 three/webgpu 原生节点。
// 原版：R3F + postprocessing（WebGL）+ realism-effects SSGI；这里：WebGPURenderer + SSGINode + TAAU/FSR1/像素风放大。
// 场景只依赖 canvas 和输入，不碰 DOM，跑在共享渲染器（src/worker.js）里。调参原型在 work/wallpaper_proto（不进仓库）。

import * as THREE from "three/webgpu";
import {
  pass, mrt, output, normalView, diffuseColor, velocity, add, vec4, vec2, uv, floor, uniform,
  packNormalToRGB, unpackRGBToNormal, sample, convertToTexture, saturate,
  hash, positionLocal, materialColor, materialRoughness, clamp,
} from "three/tsl";
import { ssgi } from "three/addons/tsl/display/SSGINode.js";
import { traa } from "three/addons/tsl/display/TRAANode.js";
import { taau } from "three/addons/tsl/display/TAAUNode.js";
import { fsr1 } from "three/addons/tsl/display/FSR1Node.js";
import { sharpen } from "three/addons/tsl/display/SharpenNode.js";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import RAPIER from "@dimforge/rapier3d-compat";

// ---------------------------------------------------------------- 原版的参数

const ACCENTS = ["#ff4060", "#ffcc00", "#20ffa0", "#4060ff"];
const shuffle = (accent = 0) => [
  { color: "#444", roughness: 0.1, metalness: 0.5 },
  { color: "#444", roughness: 0.1, metalness: 0.5 },
  { color: "#444", roughness: 0.1, metalness: 0.5 },
  { color: "white", roughness: 0.1, metalness: 0.1 },
  { color: "white", roughness: 0.1, metalness: 0.1 },
  { color: "white", roughness: 0.1, metalness: 0.1 },
  { color: ACCENTS[accent], roughness: 0.1 },
  { color: ACCENTS[accent], roughness: 0.1 },
  { color: ACCENTS[accent], roughness: 0.1 },
  { color: "#444", roughness: 0.1 },
  { color: "#444", roughness: 0.3 },
  { color: "#444", roughness: 0.3 },
  { color: "white", roughness: 0.1 },
  { color: "white", roughness: 0.2 },
  { color: "white", roughness: 0.1 },
  { color: ACCENTS[accent], roughness: 0.1, transparent: true, opacity: 0.5 },
  { color: ACCENTS[accent], roughness: 0.3 },
  { color: ACCENTS[accent], roughness: 0.1 },
];

const CAMERA_Z = 30;
const LIGHT_PER_PX = 0.0015;   // 弧度 / 主界面滚动的 CSS 像素
const FOV = 17.5;

// drei 10.7.8 <Lightformer>（core/Lightformer.js）：form circle = ringGeometry(0, 0.5, 64)，ring = ringGeometry(0.25, 0.5, 64)；
// 材质是不做色调映射的双面 MeshBasicMaterial，颜色乘以 intensity
function lightformer(form, { intensity = 1, color = "white", position, rotation, scale }) {
  const geometry = form === "ring" ? new THREE.RingGeometry(0.25, 0.5, 64) : new THREE.RingGeometry(0, 0.5, 64);
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false });
  material.color.set(color).multiplyScalar(intensity);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(...position);
  if (rotation) mesh.rotation.set(...rotation);
  mesh.scale.setScalar(scale);
  return mesh;
}

function environmentScene() {
  const env = new THREE.Scene();
  env.background = new THREE.Color(0x000000);
  const group = new THREE.Group();
  group.rotation.set(-Math.PI / 3, 0, 1);
  group.add(lightformer("circle", { intensity: 100, rotation: [Math.PI / 2, 0, 0], position: [0, 5, -9], scale: 2 }));
  group.add(lightformer("circle", { intensity: 2, rotation: [0, Math.PI / 2, 0], position: [-5, 1, -1], scale: 2 }));
  group.add(lightformer("circle", { intensity: 2, rotation: [0, Math.PI / 2, 0], position: [-5, -1, -1], scale: 2 }));
  group.add(lightformer("circle", { intensity: 2, rotation: [0, -Math.PI / 2, 0], position: [10, 1, 0], scale: 8 }));
  const ring = lightformer("ring", { intensity: 80, color: "#4060ff", position: [10, 10, 0], scale: 10 });
  group.add(ring);
  env.add(group);
  group.updateMatrixWorld(true);
  ring.lookAt(0, 0, 0);   // 原版 onUpdate={(self) => self.lookAt(0, 0, 0)}
  return env;
}

// ---------------------------------------------------------------- 场景

export async function createWallpaper(canvas, { width, height, pixelRatio = 1 }) {
  await RAPIER.init();

  // 用户在原型（work/wallpaper_proto）里对着原版调定的参数，2026-09-22
  const settings = {
    scale: 1, mode: "fsr1", ssgi: true, ssgiHalf: false,
    bloomStrength: 0.05, bloomRadius: 0, bloomThreshold: 0.75, exposure: 1.25,
    envBlur: 0.4, giIntensity: 18,
    grainAmount: 1, grainFreq: 100,   // 颗粒强度 0..1；颗粒密度 = 每单位长度多少格（球半径 1）
  };

  const renderer = new THREE.WebGPURenderer({ canvas, antialias: false });
  await renderer.init();
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(width, height, false);
  // 原版 <Canvas flat> 关掉渲染器色调映射，由 postprocessing 的 ToneMappingEffect 做（默认 AgX）
  renderer.toneMapping = THREE.AgXToneMapping;

  const camera = new THREE.PerspectiveCamera(FOV, width / height, 10, 40);
  camera.position.set(0, 0, CAMERA_Z);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#141622");
  // 原版的 SSGI（realism-effects）把每个表面整个重画：镜面反射从环境图的高 mip 取（mip = envBlur × 最大 mip，
  // 例子里 envBlur 0.8），灯片反射成一团柔光而不是两个亮点。这里用「环境图整体模糊」近似：envBlur → PMREM 的 sigma
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = environmentScene();
  let envTarget = null;
  function buildEnvironment() {
    envTarget?.dispose();
    envTarget = pmrem.fromScene(envScene, settings.envBlur * 0.3, 0.1, 100, { size: 256 });
    scene.environment = envTarget.texture;
  }
  buildEnvironment();

  // ---- 表面颗粒：把球面切成小格，每格一个随机数，按它微调颜色明暗和粗糙度。
  // 用物体自身坐标（positionLocal）取格子，颗粒粘在球面上跟着转，不会像屏幕噪点那样闪。
  const grainAmount = uniform(settings.grainAmount);
  const grainFreq = uniform(settings.grainFreq);
  const cell = positionLocal.mul(grainFreq).floor().add(4096);   // 加偏移：hash 把负数转无符号会全变成 0
  const grain = hash(cell.x.add(hash(cell.y.add(hash(cell.z).mul(65536))).mul(65536)));
  const grain2 = hash(grain.mul(65536).add(977));
  function grainyMaterial() {
    const m = new THREE.MeshStandardNodeMaterial();
    // 明暗 ±grainAmount×35%，粗糙度 ±grainAmount×0.4：亮处高光变成细碎的点，暗处也有颗粒
    m.colorNode = materialColor.mul(grain.sub(0.5).mul(grainAmount).mul(0.7).add(1));
    m.roughnessNode = clamp(materialRoughness.add(grain2.sub(0.5).mul(grainAmount).mul(0.8)), 0.02, 1);
    return m;
  }

  // ---- 物理：零重力，每个球每帧被拉向中心；鼠标处一个运动学球把它们推开
  const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
  const rand = (range) => (Math.random() - 0.5) * range;   // THREE.MathUtils.randFloatSpread
  const geometry = new THREE.SphereGeometry(1, 64, 64);
  let accent = 0;
  let lightTarget = 0;
  const spheres = shuffle(accent).map((props) => {
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(rand(10), rand(10), rand(10)).setLinearDamping(4).setAngularDamping(1),
    );
    world.createCollider(RAPIER.ColliderDesc.ball(1).setFriction(0.1), body);
    const material = grainyMaterial();
    const mesh = new THREE.Mesh(geometry, material);
    scene.add(mesh);
    const sphere = { body, mesh, target: new THREE.Color() };
    applyLook(sphere, props, true);
    return sphere;
  });
  function applyLook(sphere, { color, roughness = 0.5, metalness = 0, transparent = false, opacity = 1 }, immediate = false) {
    const m = sphere.mesh.material;
    sphere.target.set(color);
    if (immediate) m.color.copy(sphere.target);
    m.roughness = roughness;
    m.metalness = metalness;
    if (m.transparent !== transparent) { m.transparent = transparent; m.needsUpdate = true; }
    m.opacity = opacity;
  }

  const pointerBody = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, 0, 0));
  world.createCollider(RAPIER.ColliderDesc.ball(1), pointerBody);
  const mouse = { x: 0, y: 0 };   // 归一化设备坐标 -1..1，和 R3F 的 state.mouse 一样

  // ---- 渲染管线
  //  场景（低分辨率，MRT）→ SSGI（同样低分辨率，可再降一半）→ 合成 → 放大到屏幕分辨率 → 叠泛光
  const pipeline = new THREE.RenderPipeline(renderer);
  const scenePass = pass(scene, camera);
  scenePass.setMRT(mrt({ output, diffuseColor, normal: packNormalToRGB(normalView), velocity }));
  const color = scenePass.getTextureNode("output");
  const diffuse = scenePass.getTextureNode("diffuseColor");
  const depth = scenePass.getTextureNode("depth");
  const normalPacked = scenePass.getTextureNode("normal");
  const vel = scenePass.getTextureNode("velocity");
  scenePass.getTexture("diffuseColor").type = THREE.UnsignedByteType;
  scenePass.getTexture("normal").type = THREE.UnsignedByteType;
  const normal = sample((u) => unpackRGBToNormal(normalPacked.sample(u)));

  const gi = ssgi(color, depth, normal, camera);
  gi.sliceCount.value = 2;
  gi.stepCount.value = 8;
  // SSGINode 每帧按「屏幕分辨率」调自己的大小，这里改成跟着内部分辨率走，否则降分辨率省不到 SSGI 这块
  const ssgiSetSize = gi.setSize.bind(gi);
  gi.setSize = (w, h) => {
    const s = settings.scale * (settings.ssgiHalf ? 0.5 : 1);
    ssgiSetSize(Math.max(1, Math.floor(w * s)), Math.max(1, Math.floor(h * s)));
  };

  const withGI = vec4(add(color.rgb.mul(gi.getAONode()), diffuse.rgb.mul(gi.getGINode().rgb)), color.a);
  // 合成结果也按内部分辨率存成纹理，放大节点从这里读。不开 SSGI 时直接用场景通道的颜色（本来就是内部分辨率）
  const compositeGI = convertToTexture(withGI);
  const compositePlain = color;

  const lowSize = uniform(new THREE.Vector2(1, 1));

  // 每种组合（放大方式 × 开不开 SSGI）的节点只建一次，切换时复用，历史缓冲不会越积越多
  const outputs = new Map();
  const blooms = [];
  function outputFor(mode, withSSGI) {
    const key = `${mode}:${withSSGI}`;
    if (outputs.has(key)) return outputs.get(key);
    const composite = withSSGI ? compositeGI : compositePlain;
    let upscaled;
    if (mode === "taau") {
      // TAAU：低分辨率抖动采样累积成屏幕分辨率，再轻微锐化
      upscaled = sharpen(taau(composite, depth, vel, camera).getTextureNode(), 0.2);
    } else {
      // FSR1 和像素风都先在低分辨率做 TRAA 抗锯齿（FSR1 要求输入已抗锯齿；像素风靠它压住闪烁）
      const aa = traa(composite, depth, vel, camera).getTextureNode();
      if (mode === "fsr1") {
        upscaled = fsr1(aa);
      } else {
        // 像素风：采样点对齐到低分辨率纹素中心 = 最近邻整格放大
        const snapped = floor(uv().mul(lowSize)).add(0.5).div(lowSize);
        upscaled = aa.sample(snapped);
      }
    }
    // 原版 EffectComposer 用默认的 8 位帧缓冲，画面在泛光和色调映射之前就被截到 0..1，
    // 灯片反射出来的高光（强度 100）不会炸成一片白。这里照样截断再做泛光：
    // Bloom(mipmapBlur, luminanceThreshold 0.1, intensity 0.9)
    const glow = bloom(vec4(saturate(composite.rgb), 1), settings.bloomStrength, settings.bloomRadius, settings.bloomThreshold);
    blooms.push(glow);
    const node = vec4(saturate(upscaled.rgb).add(glow.rgb), 1);
    outputs.set(key, node);
    return node;
  }

  function buildPipeline() {
    pipeline.outputNode = outputFor(settings.mode, settings.ssgi);
    pipeline.needsUpdate = true;
  }

  function applyScale() {
    compositeGI.setResolutionScale(settings.scale);
    scenePass.setResolutionScale(settings.scale);
  }

  applyScale();
  buildPipeline();

  // ---- 每帧
  const vec = new THREE.Vector3();
  let last = performance.now();
  const drawSize = new THREE.Vector2();

  // 物理按固定步长 1/120 秒走，和画面帧率无关：画面锁 30 帧，物理要是也跟着 30 帧走，
  // 鼠标球一步跳 33ms 的距离，快速划过时会穿过小球、推得不对。每个显示器节拍都调 step()，攒够一步走一步。
  // 原版每画一帧（60Hz 下）给每个球一次 0.2 倍的冲量，这里按步长折算，拉力和原版 60 帧时一样。
  const PHYSICS_DT = 1 / 120;
  let lastStep = null;
  let accumulated = 0;
  function physicsStep() {
    // 鼠标 → 运动学球（R3F 的 viewport 是相机到原点那一层的可见宽高）
    const viewH = 2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)) * CAMERA_Z;
    const viewW = viewH * camera.aspect;
    pointerBody.setNextKinematicTranslation({ x: (mouse.x * viewW) / 2, y: (mouse.y * viewH) / 2, z: 0 });
    for (const s of spheres) {
      const t = s.body.translation();
      vec.set(t.x, t.y, t.z).negate().multiplyScalar(0.2 * PHYSICS_DT * 60);
      s.body.applyImpulse(vec, true);
    }
    world.timestep = PHYSICS_DT;
    world.step();
  }
  function step(now) {
    if (lastStep === null) lastStep = now;
    accumulated += Math.min(0.1, (now - lastStep) / 1000);   // 停过一阵（被盖住）回来不补算
    lastStep = now;
    while (accumulated >= PHYSICS_DT) {
      physicsStep();
      accumulated -= PHYSICS_DT;
    }
  }

  function frame(now) {
    const delta = Math.min(0.1, (now - last) / 1000);
    last = now;

    for (const s of spheres) {
      const t = s.body.translation();
      const r = s.body.rotation();
      s.mesh.position.set(t.x, t.y, t.z);
      s.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      // maath easing.dampC(color, target, 0.2, delta) 的近似
      s.mesh.material.color.lerp(s.target, 1 - Math.exp(-delta / 0.2 * 4));
    }

    // 光源跟着主界面的滚动转：整个环境（灯片）绕视线方向（z 轴）转，灯从上面、侧面、下面绕过去，
    // 不会像绕竖轴转那样从正面扫过（强度 100 的主灯片正对镜头时反光很刺眼）。慢慢追上目标角度，不会一跳一跳
    const rot = scene.environmentRotation;
    rot.z += (lightTarget - rot.z) * (1 - Math.exp(-delta / 0.35));

    renderer.getDrawingBufferSize(drawSize);
    lowSize.value.set(Math.max(1, Math.floor(drawSize.x * settings.scale)), Math.max(1, Math.floor(drawSize.y * settings.scale)));
    pipeline.render();
  }

  return {
    renderer,
    step,
    frame,
    settings,
    setMouse(x, y) { mouse.x = x; mouse.y = y; },
    nextAccent() {
      accent = (accent + 1) % ACCENTS.length;
      shuffle(accent).forEach((props, i) => applyLook(spheres[i], props));
    },
    // 主界面的「小球颜色」按钮：0..3 对应原版的四种强调色，颜色渐变过去
    setAccent(index) {
      const next = ((Math.round(index) % ACCENTS.length) + ACCENTS.length) % ACCENTS.length;
      if (next === accent) return;
      accent = next;
      shuffle(accent).forEach((props, i) => applyLook(spheres[i], props));
    },
    // 主界面滚动了多少（CSS 像素）→ 光源绕视线转的角度：每滚 1000px 转约 86°
    setLightScroll(y) { lightTarget = (Number(y) || 0) * LIGHT_PER_PX; },
    set(patch) {
      const before = { ...settings };
      Object.assign(settings, patch);
      if (settings.scale !== before.scale) applyScale();
      for (const b of blooms) {
        b.strength.value = settings.bloomStrength;
        b.radius.value = settings.bloomRadius;
        b.threshold.value = settings.bloomThreshold;
      }
      renderer.toneMappingExposure = settings.exposure;
      gi.giIntensity.value = settings.giIntensity;
      grainAmount.value = settings.grainAmount;
      grainFreq.value = settings.grainFreq;
      if (settings.envBlur !== before.envBlur) buildEnvironment();
      if (settings.mode !== before.mode || settings.ssgi !== before.ssgi) buildPipeline();
    },
    resize(w, h) {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    },
    internalSize() { return { w: lowSize.value.x, h: lowSize.value.y, fullW: drawSize.x, fullH: drawSize.y }; },
  };
}

