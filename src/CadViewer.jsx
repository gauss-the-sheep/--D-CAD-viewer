import React, { useState, useRef, useCallback, useEffect } from "react";
import * as THREE from "three";

// ---------- Minimal DXF parser (handles LINE, LWPOLYLINE, POLYLINE, CIRCLE, ARC, POINT) ----------
function parseDXF(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const pairs = [];
  for (let i = 0; i < lines.length - 1; i += 2) {
    const code = parseInt(lines[i].trim(), 10);
    const value = lines[i + 1] !== undefined ? lines[i + 1].trim() : "";
    pairs.push({ code, value });
  }
  return reparseDXFEntities(pairs);
}

// More robust pass dedicated to LWPOLYLINE/LINE/CIRCLE/ARC/POINT vertex grouping
function reparseDXFEntities(pairs) {
  const entities = [];
  let inEntities = false;
  let cur = null;
  let pendingVertex = {};

  const flushVertex = () => {
    if (pendingVertex.x !== undefined && pendingVertex.y !== undefined && cur) {
      cur.points.push([pendingVertex.x, pendingVertex.y, pendingVertex.z || cur.elevation || 0]);
    }
    pendingVertex = {};
  };

  const finish = () => {
    if (cur) {
      flushVertex();
      if (cur.type === "LINE" && cur._x !== undefined) {
        cur.points = [
          [cur._x, cur._y, cur._z || 0],
          [cur._x2, cur._y2, cur._z2 || 0],
        ];
      }
      if (cur.type === "CIRCLE" || cur.type === "ARC") {
        cur.center = [cur._x || 0, cur._y || 0, cur._z || 0];
      }
      if (cur.type === "POINT") {
        cur.points = [[cur._x || 0, cur._y || 0, cur._z || 0]];
      }
      if (cur.points && cur.points.length > 0) entities.push(cur);
    }
    cur = null;
  };

  for (let i = 0; i < pairs.length; i++) {
    const { code, value } = pairs[i];
    if (code === 2 && value === "ENTITIES") {
      inEntities = true;
      continue;
    }
    if (code === 0 && value === "ENDSEC") {
      if (inEntities) {
        finish();
        inEntities = false;
      }
      continue;
    }
    if (!inEntities) continue;

    if (code === 0) {
      finish();
      if (value === "LINE") cur = { type: "LINE", points: [], layer: "0" };
      else if (value === "LWPOLYLINE" || value === "POLYLINE")
        cur = { type: "POLYLINE", points: [], layer: "0", closed: false, elevation: 0 };
      else if (value === "CIRCLE") cur = { type: "CIRCLE", points: [], layer: "0", radius: 1 };
      else if (value === "ARC") cur = { type: "ARC", points: [], layer: "0", radius: 1, startAngle: 0, endAngle: 360 };
      else if (value === "POINT") cur = { type: "POINT", points: [], layer: "0" };
      else cur = null;
      continue;
    }

    if (!cur) continue;

    switch (code) {
      case 8:
        cur.layer = value;
        break;
      case 10:
        if (cur.type === "POLYLINE") {
          flushVertex();
          pendingVertex.x = parseFloat(value);
        } else {
          cur._x = parseFloat(value);
        }
        break;
      case 20:
        if (cur.type === "POLYLINE") pendingVertex.y = parseFloat(value);
        else cur._y = parseFloat(value);
        break;
      case 30:
        if (cur.type === "POLYLINE") pendingVertex.z = parseFloat(value);
        else cur._z = parseFloat(value);
        break;
      case 11:
        cur._x2 = parseFloat(value);
        break;
      case 21:
        cur._y2 = parseFloat(value);
        break;
      case 31:
        cur._z2 = parseFloat(value);
        break;
      case 38:
        cur.elevation = parseFloat(value);
        break;
      case 40:
        cur.radius = parseFloat(value);
        break;
      case 50:
        cur.startAngle = parseFloat(value);
        break;
      case 51:
        cur.endAngle = parseFloat(value);
        break;
      case 70:
        if (cur.type === "POLYLINE") cur.closed = (parseInt(value, 10) & 1) === 1;
        break;
      default:
        break;
    }
  }
  finish();
  return entities;
}

// ---------- Build THREE objects from parsed entities ----------
function buildSceneFromEntities(entities) {
  // compute bounds for centroid normalization
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const collect = (x, y, z) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  };
  entities.forEach((e) => {
    if (e.points) e.points.forEach((p) => collect(p[0], p[1], p[2] || 0));
    if (e.center) collect(e.center[0], e.center[1], e.center[2] || 0);
  });
  if (!isFinite(minX)) { minX = maxX = minY = maxY = minZ = maxZ = 0; }

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  const sizeX = maxX - minX || 1;
  const sizeY = maxY - minY || 1;
  const diag = Math.sqrt(sizeX * sizeX + sizeY * sizeY);

  // estimate wall height based on plan dimensions
  let H = 3.0;
  if (diag > 5000) {
    H = 2800; // millimeters
  } else if (diag > 400) {
    H = 9.0; // feet
  } else {
    H = Math.max(1.5, Math.min(2.8, diag * 0.12)); // meters / generic units
  }

  // group entities by layer
  const layerMap = {};
  entities.forEach((e) => {
    const layer = e.layer || "0";
    if (!layerMap[layer]) layerMap[layer] = [];
    layerMap[layer].push(e);
  });

  const layerColors = [
    0x5dcaa5, 0xf0997b, 0x85b7eb, 0xed93b1, 0xefa84a, 0xb4b2a9, 0x97c459, 0xafa9ec,
  ];
  let colorIdx = 0;

  const groups = {};
  const elevationLayers = []; // layers whose entities carry distinct Z -> candidate for terrain

  Object.keys(layerMap).forEach((layerName) => {
    const group = new THREE.Group();
    group.name = layerName;
    const color = layerColors[colorIdx % layerColors.length];
    colorIdx++;

    const isWallLayer = !/contour|road|drainage|topo|terrain|landscape|plant|flora|tree/i.test(layerName);

    const lineMat = new THREE.LineBasicMaterial({ color });
    const fillMat = new THREE.MeshStandardMaterial({
      color,
      side: THREE.DoubleSide,
      metalness: 0.1,
      roughness: 0.8,
    });

    let hasZVariation = false;
    let lastZ = null;

    layerMap[layerName].forEach((e) => {
      const toV3 = (p) => new THREE.Vector3(p[0] - cx, (p[2] || 0) - cz, -(p[1] - cy)); // CAD XY -> Three XZ, Y=up

      if (e.type === "LINE" || e.type === "POLYLINE") {
        if (e.points.length < 2) return;
        const verts = e.points.map(toV3);
        if (e.closed && verts.length > 2) verts.push(verts[0]);
        const geo = new THREE.BufferGeometry().setFromPoints(verts);
        const line = new THREE.Line(geo, lineMat);
        line.name = "floor-line";
        line.userData.wallMeshes = []; // will hold one mesh per wall segment
        group.add(line);
        
        let entityHasZVariation = false;
        let lastEntityZ = null;
        e.points.forEach((p) => {
          if (lastEntityZ !== null && Math.abs((p[2] || 0) - lastEntityZ) > 0.001) {
            entityHasZVariation = true;
          }
          lastEntityZ = p[2] || 0;
          if (lastZ !== null && Math.abs((p[2] || 0) - lastZ) > 0.001) hasZVariation = true;
          lastZ = p[2] || 0;
        });

        // Generate one wall mesh per segment so each side can be hidden independently
        if (isWallLayer && !entityHasZVariation) {
          const segMat = new THREE.MeshStandardMaterial({
            color,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.45,
            metalness: 0.1,
            roughness: 0.5,
            depthWrite: true,
          });

          for (let k = 0; k < verts.length - 1; k++) {
            const p1 = verts[k];
            const p2 = verts[k + 1];

            const segPositions = [
              // Triangle 1 (p1_bottom, p2_bottom, p2_top)
              p1.x, p1.y,     p1.z,
              p2.x, p2.y,     p2.z,
              p2.x, p2.y + H, p2.z,
              // Triangle 2 (p1_bottom, p2_top, p1_top)
              p1.x, p1.y,     p1.z,
              p2.x, p2.y + H, p2.z,
              p1.x, p1.y + H, p1.z,
            ];

            const wallGeo = new THREE.BufferGeometry();
            wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(segPositions, 3));
            wallGeo.computeVertexNormals();

            const wallMesh = new THREE.Mesh(wallGeo, segMat);
            wallMesh.name = "wall";
            // Each segment knows its floor line; floor line knows all segment meshes
            wallMesh.userData.floorLine = line;
            line.userData.wallMeshes.push(wallMesh);
            group.add(wallMesh);
          }
        }
      } else if (e.type === "CIRCLE") {
        const segs = 48;
        const pts = [];
        for (let s = 0; s <= segs; s++) {
          const a = (s / segs) * Math.PI * 2;
          pts.push(
            toV3([
              e.center[0] + Math.cos(a) * e.radius,
              e.center[1] + Math.sin(a) * e.radius,
              e.center[2] || 0,
            ])
          );
        }
        const geo = new THREE.BufferGeometry().setFromPoints(pts);
        group.add(new THREE.Line(geo, lineMat));
      } else if (e.type === "ARC") {
        const segs = 32;
        const pts = [];
        const startRad = (e.startAngle * Math.PI) / 180;
        let endRad = (e.endAngle * Math.PI) / 180;
        if (endRad < startRad) endRad += Math.PI * 2;
        for (let s = 0; s <= segs; s++) {
          const a = startRad + ((endRad - startRad) * s) / segs;
          pts.push(
            toV3([
              e.center[0] + Math.cos(a) * e.radius,
              e.center[1] + Math.sin(a) * e.radius,
              e.center[2] || 0,
            ])
          );
        }
        const geo = new THREE.BufferGeometry().setFromPoints(pts);
        group.add(new THREE.Line(geo, lineMat));
      } else if (e.type === "POINT") {
        const geo = new THREE.SphereGeometry(diag * 0.003, 8, 8);
        const mesh = new THREE.Mesh(geo, fillMat);
        const v = toV3(e.points[0]);
        mesh.position.copy(v);
        group.add(mesh);
      }
    });

    groups[layerName] = group;
    if (hasZVariation) elevationLayers.push(layerName);
  });

  return { groups, bounds: { minX, maxX, minY, maxY, minZ, maxZ, cx, cy, cz, diag }, elevationLayers, entityCount: entities.length };
}

// ---------- Sample demo data (used when no file uploaded) ----------
function generateDemoEntities() {
  const entities = [];
  // Terrain contours (concentric-ish rings with varying Z, layer CONTOURS)
  const ringCount = 6;
  for (let r = 0; r < ringCount; r++) {
    const radius = 20 + r * 14;
    const z = r * 1.8;
    const pts = [];
    const segs = 40;
    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const wobble = 1 + 0.15 * Math.sin(a * 3 + r);
      pts.push([Math.cos(a) * radius * wobble, Math.sin(a) * radius * wobble, z]);
    }
    entities.push({ type: "POLYLINE", points: pts, layer: "CONTOURS", closed: true, elevation: z });
  }

  // Road centerline + kerbs (layer ROADS)
  const roadPts1 = [];
  const roadPts2 = [];
  for (let s = 0; s <= 30; s++) {
    const t = s / 30;
    const x = -90 + t * 180;
    const y = Math.sin(t * Math.PI * 1.4) * 25;
    roadPts1.push([x, y - 4, 0.2]);
    roadPts2.push([x, y + 4, 0.2]);
  }
  entities.push({ type: "POLYLINE", points: roadPts1, layer: "ROADS", closed: false });
  entities.push({ type: "POLYLINE", points: roadPts2, layer: "ROADS", closed: false });

  // Building footprints (layer STRUCTURES)
  const buildings = [
    { x: 30, y: 30, w: 14, h: 10 },
    { x: -40, y: -20, w: 18, h: 12 },
    { x: 10, y: -45, w: 10, h: 10 },
  ];
  buildings.forEach((b) => {
    const pts = [
      [b.x - b.w / 2, b.y - b.h / 2, 0],
      [b.x + b.w / 2, b.y - b.h / 2, 0],
      [b.x + b.w / 2, b.y + b.h / 2, 0],
      [b.x - b.w / 2, b.y + b.h / 2, 0],
    ];
    entities.push({ type: "POLYLINE", points: pts, layer: "STRUCTURES", closed: true });
  });

  // Drainage points (layer DRAINAGE)
  for (let i = 0; i < 6; i++) {
    entities.push({
      type: "POINT",
      points: [[-60 + i * 24, -10 + (i % 2) * 6, 0.1]],
      layer: "DRAINAGE",
    });
  }

  return entities;
}

// ---------- Main React component ----------
export default function CadViewer() {
  const mountRef = useRef(null);
  const sceneRef = useRef(null);
  const cameraRef = useRef(null);
  const rendererRef = useRef(null);
  const controlsRef = useRef(null);
  const layerGroupsRef = useRef({});
  const animFrameRef = useRef(null);
  // Tracks whether a pointer moved enough to count as a drag (suppresses click)
  const pointerMovedRef = useRef(false);
  const pointerDownPosRef = useRef({ x: 0, y: 0 });

  const [fileName, setFileName] = useState(null);
  const [status, setStatus] = useState("idle"); // idle | parsing | ready | error | dwg-warning
  const [errorMsg, setErrorMsg] = useState("");
  const [layers, setLayers] = useState([]); // [{name, visible, color}]
  const [entityCount, setEntityCount] = useState(0);
  const [wireframe, setWireframe] = useState(false);
  const [usingDemo, setUsingDemo] = useState(true);
  const [stats, setStats] = useState(null);
  const [showWalls, setShowWalls] = useState(true);

  const fileInputRef = useRef(null);

  // ---------- Three.js init ----------
  useEffect(() => {
    const mount = mountRef.current;
    const width = mount.clientWidth;
    const height = mount.clientHeight;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x14171c);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100000);
    camera.position.set(120, 120, 160);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    mount.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    // Lighting
    const hemi = new THREE.HemisphereLight(0xbfd6ff, 0x2a2a28, 0.6);
    scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 1.1);
    dir.position.set(150, 220, 100);
    dir.castShadow = true;
    scene.add(dir);
    const fill = new THREE.DirectionalLight(0x88aaff, 0.25);
    fill.position.set(-150, 80, -100);
    scene.add(fill);

    // Grid + axes helper
    const grid = new THREE.GridHelper(400, 40, 0x3a3f47, 0x23262c);
    scene.add(grid);

    // OrbitControls (manual minimal implementation via pointer events,
    // since three/examples addon import path varies by bundler — implement directly)
    const controls = createOrbitControls(camera, renderer.domElement);
    controlsRef.current = controls;

    const animate = () => {
      animFrameRef.current = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    // --- Wall click-toggle via raycasting ---
    const raycaster = new THREE.Raycaster();
    // Line raycasting needs a threshold
    raycaster.params.Line = { threshold: 0.5 };
    const mouse = new THREE.Vector2();

    const handlePointerDown = (e) => {
      if (e.button !== 0) return;
      pointerMovedRef.current = false;
      pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    };

    const handlePointerUp = (e) => {
      if (e.button !== 0) return;
      const dx = e.clientX - pointerDownPosRef.current.x;
      const dy = e.clientY - pointerDownPosRef.current.y;
      // If moved more than 5px, treat as drag — skip click
      if (Math.sqrt(dx * dx + dy * dy) > 5) return;

      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(mouse, camera);

      // Collect clickable objects:
      //   • Visible wall meshes (to hide on click)
      //   • Floor lines that have at least one hidden wall segment (to restore on click)
      const clickTargets = [];
      Object.values(layerGroupsRef.current).forEach((g) => {
        g.traverse((obj) => {
          if (obj.name === "wall" && obj.visible) {
            clickTargets.push(obj);
          }
          if (obj.name === "floor-line" && Array.isArray(obj.userData.wallMeshes)) {
            // Only add the floor line if at least one of its segments is hidden
            if (obj.userData.wallMeshes.some((m) => !m.visible)) {
              clickTargets.push(obj);
            }
          }
        });
      });

      const intersects = raycaster.intersectObjects(clickTargets, false);
      if (intersects.length === 0) return;

      const hit = intersects[0].object;
      if (hit.name === "wall") {
        // Hide only this one wall segment; its floor line stays visible
        hit.visible = false;
      } else if (hit.name === "floor-line" && Array.isArray(hit.userData.wallMeshes)) {
        // Restore all hidden segments for this entity
        hit.userData.wallMeshes.forEach((m) => { m.visible = true; });
      }
    };

    renderer.domElement.addEventListener("pointerdown", handlePointerDown);
    renderer.domElement.addEventListener("pointerup", handlePointerUp);

    const handleResize = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("resize", handleResize);
      cancelAnimationFrame(animFrameRef.current);
      controls.dispose();
      renderer.domElement.removeEventListener("pointerdown", handlePointerDown);
      renderer.domElement.removeEventListener("pointerup", handlePointerUp);
      renderer.dispose();
      if (mount.contains(renderer.domElement)) mount.removeChild(renderer.domElement);
    };
  }, []);

  // ---------- Load entities into scene ----------
  const loadEntities = useCallback((entities, name) => {
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    const controls = controlsRef.current;

    // clear old layer groups
    Object.values(layerGroupsRef.current).forEach((g) => scene.remove(g));
    layerGroupsRef.current = {};

    const { groups, bounds, elevationLayers, entityCount: count } = buildSceneFromEntities(entities);
    layerGroupsRef.current = groups;

    Object.values(groups).forEach((g) => {
      g.traverse((obj) => {
        if (obj.name === "wall") {
          obj.visible = showWalls;
        }
      });
      scene.add(g);
    });

    const layerList = Object.keys(groups).map((name, idx) => ({
      name,
      visible: true,
      hasElevation: elevationLayers.includes(name),
    }));
    setLayers(layerList);
    setEntityCount(count);
    setStats({
      width: (bounds.maxX - bounds.minX).toFixed(1),
      depth: (bounds.maxY - bounds.minY).toFixed(1),
      heightRange: (bounds.maxZ - bounds.minZ).toFixed(2),
      layerCount: layerList.length,
    });

    // Fit camera to bounds
    const diag = Math.max(bounds.diag, 10);
    camera.position.set(diag * 0.6, diag * 0.55, diag * 0.6);
    controls.target.set(0, 0, 0);
    controls.update();

    setFileName(name);
    setStatus("ready");
  }, [showWalls]);

  const loadDemo = useCallback(() => {
    setUsingDemo(true);
    const entities = generateDemoEntities();
    loadEntities(entities, "demo-civil-site.dxf (sample)");
  }, [loadEntities]);

  // Load demo on mount
  useEffect(() => {
    loadDemo();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- File handling ----------
  const handleFile = useCallback(
    (file) => {
      if (!file) return;
      setErrorMsg("");
      const lower = file.name.toLowerCase();

      if (lower.endsWith(".dwg")) {
        setStatus("dwg-warning");
        setFileName(file.name);
        return;
      }

      if (!lower.endsWith(".dxf")) {
        setStatus("error");
        setErrorMsg("Unsupported file type. Please upload a .dxf file (.dwg detected but not parseable in-browser — see note below).");
        return;
      }

      setStatus("parsing");
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const text = e.target.result;
          const entities = parseDXF(text);
          if (entities.length === 0) {
            setStatus("error");
            setErrorMsg("No drawable entities found in this DXF. The file may use unsupported entity types (e.g. blocks/inserts, splines) or a format variant this parser doesn't cover.");
            return;
          }
          setUsingDemo(false);
          loadEntities(entities, file.name);
        } catch (err) {
          setStatus("error");
          setErrorMsg("Failed to parse DXF: " + err.message);
        }
      };
      reader.onerror = () => {
        setStatus("error");
        setErrorMsg("Could not read the file.");
      };
      reader.readAsText(file);
    },
    [loadEntities]
  );

  const onDrop = useCallback(
    (e) => {
      e.preventDefault();
      const file = e.dataTransfer.files[0];
      handleFile(file);
    },
    [handleFile]
  );

  const toggleLayer = useCallback((layerName) => {
    setLayers((prev) =>
      prev.map((l) => {
        if (l.name === layerName) {
          const newVisible = !l.visible;
          if (layerGroupsRef.current[layerName]) {
            layerGroupsRef.current[layerName].visible = newVisible;
          }
          return { ...l, visible: newVisible };
        }
        return l;
      })
    );
  }, []);

  const toggleWireframe = useCallback(() => {
    setWireframe((w) => {
      const next = !w;
      Object.values(layerGroupsRef.current).forEach((g) => {
        g.traverse((obj) => {
          if (obj.material && obj.material.wireframe !== undefined) {
            obj.material.wireframe = next;
          }
        });
      });
      return next;
    });
  }, []);

  const toggleWalls = useCallback((visible) => {
    setShowWalls(visible);
    Object.values(layerGroupsRef.current).forEach((g) => {
      g.traverse((obj) => {
        if (obj.name === "wall") {
          obj.visible = visible;
        }
      });
    });
  }, []);

  const setView = useCallback((preset) => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const d = (stats ? Math.max(parseFloat(stats.width), parseFloat(stats.depth)) : 150) * 1.1 || 150;
    const presets = {
      plan: [0, d * 1.4, 0.01],
      front: [0, d * 0.3, d * 1.2],
      side: [d * 1.2, d * 0.3, 0],
      iso: [d * 0.7, d * 0.65, d * 0.7],
    };
    const [x, y, z] = presets[preset] || presets.iso;
    camera.position.set(x, y, z);
    controls.target.set(0, 0, 0);
    controls.update();
  }, [stats]);

  return (
    <div style={styles.app}>
      <header style={styles.header}>
        <div style={styles.headerLeft}>
          <div style={styles.logoMark}>⟁</div>
          <div>
            <div style={styles.title}>Sitecast</div>
            <div style={styles.subtitle}>CAD-to-3D civil viewer</div>
          </div>
        </div>
        <div style={styles.headerRight}>
          {fileName && (
            <span style={styles.fileBadge}>
              {usingDemo ? "Sample drawing" : fileName}
            </span>
          )}
        </div>
      </header>

      <div style={styles.body}>
        <aside style={styles.sidebar}>
          <div style={styles.uploadZone}
            onDragOver={(e) => e.preventDefault()}
            onDrop={onDrop}
            onClick={() => fileInputRef.current?.click()}
          >
            <div style={styles.uploadIcon}>↑</div>
            <div style={styles.uploadText}>Drop a .dxf file here</div>
            <div style={styles.uploadSubtext}>or click to browse · .dwg accepted, see note</div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".dxf,.dwg"
              style={{ display: "none" }}
              onChange={(e) => handleFile(e.target.files[0])}
            />
          </div>

          {status === "parsing" && (
            <div style={styles.statusBox("info")}>Parsing drawing…</div>
          )}

          {status === "error" && (
            <div style={styles.statusBox("error")}>{errorMsg}</div>
          )}

          {status === "dwg-warning" && (
            <div style={styles.statusBox("warning")}>
              <div style={{ fontWeight: 500, marginBottom: 4 }}>DWG can't be parsed in-browser</div>
              <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                DWG is Autodesk's closed binary format. Convert it to DXF first using the free{" "}
                <a href="https://www.opendesign.com/guestfiles/oda_file_converter" target="_blank" rel="noreferrer" style={styles.link}>
                  ODA File Converter
                </a>{" "}
                or by re-saving as DXF from AutoCAD/BricsCAD, then upload the .dxf here.
              </div>
            </div>
          )}

          {status === "ready" && !usingDemo && (
            <div style={styles.statusBox("success")}>Loaded {entityCount} entities across {layers.length} layers.</div>
          )}

          <button style={styles.demoButton} onClick={loadDemo}>
            ↺ Reset to sample drawing
          </button>

          <div style={styles.sectionLabel}>Camera presets</div>
          <button style={styles.centraliseBtn} onClick={() => setView("iso")}>
            ⊕ Centralise
          </button>
          <div style={styles.viewGrid}>
            <button style={styles.viewBtn} onClick={() => setView("plan")}>Plan</button>
            <button style={styles.viewBtn} onClick={() => setView("front")}>Front</button>
            <button style={styles.viewBtn} onClick={() => setView("side")}>Side</button>
            <button style={styles.viewBtn} onClick={() => setView("iso")}>Isometric</button>
          </div>

          <div style={styles.sectionLabel}>Display</div>
          <label style={styles.checkRow}>
            <input type="checkbox" checked={wireframe} onChange={toggleWireframe} />
            <span>Wireframe</span>
          </label>
          <label style={styles.checkRow}>
            <input type="checkbox" checked={showWalls} onChange={(e) => toggleWalls(e.target.checked)} />
            <span>Show 3D Walls</span>
          </label>

          {layers.length > 0 && (
            <>
              <div style={styles.sectionLabel}>Layers ({layers.length})</div>
              <div style={styles.layerList}>
                {layers.map((l) => (
                  <label key={l.name} style={styles.checkRow}>
                    <input type="checkbox" checked={l.visible} onChange={() => toggleLayer(l.name)} />
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {l.name}
                    </span>
                    {l.hasElevation && <span style={styles.elevTag}>Z</span>}
                  </label>
                ))}
              </div>
            </>
          )}

          {stats && (
            <div style={styles.statsBox}>
              <div style={styles.statRow}><span>Extent X</span><span>{stats.width} u</span></div>
              <div style={styles.statRow}><span>Extent Y</span><span>{stats.depth} u</span></div>
              <div style={styles.statRow}><span>Z range</span><span>{stats.heightRange} u</span></div>
            </div>
          )}
        </aside>

        <main style={styles.viewport}>
          <div ref={mountRef} style={styles.canvasMount} />
          <div style={styles.hint}>
            Drag to orbit · scroll to zoom · right-drag to pan · click wall to hide / click floor line to restore
          </div>
        </main>
      </div>
    </div>
  );
}

// ---------- Lightweight OrbitControls (no external addon import needed) ----------
function createOrbitControls(camera, domElement) {
  const target = new THREE.Vector3(0, 0, 0);
  let spherical = new THREE.Spherical();
  let sphericalDelta = new THREE.Spherical(0, 0, 0);
  let scale = 1;
  let panOffset = new THREE.Vector3();

  const offset = new THREE.Vector3();
  const STATE = { NONE: -1, ROTATE: 0, PAN: 1 };
  let state = STATE.NONE;

  const rotateStart = new THREE.Vector2();
  const rotateEnd = new THREE.Vector2();
  const rotateDelta = new THREE.Vector2();
  const panStart = new THREE.Vector2();
  const panEnd = new THREE.Vector2();
  const panDelta = new THREE.Vector2();

  const rotateSpeed = 0.35;
  const panSpeed = 0.35;
  const zoomSpeed = 0.3;
  const dampingFactor = 0.08;
  const minDistance = 1;
  const maxDistance = 100000;
  const minPolarAngle = 0.01;
  const maxPolarAngle = Math.PI - 0.01;

  function getZoomScale() {
    return Math.pow(0.95, zoomSpeed);
  }

  function rotateLeft(angle) {
    sphericalDelta.theta -= angle;
  }
  function rotateUp(angle) {
    sphericalDelta.phi -= angle;
  }

  function panLeft(distance, m) {
    const v = new THREE.Vector3();
    v.setFromMatrixColumn(m, 0);
    v.multiplyScalar(-distance);
    panOffset.add(v);
  }
  function panUp(distance, m) {
    const v = new THREE.Vector3();
    v.setFromMatrixColumn(m, 1);
    v.multiplyScalar(distance);
    panOffset.add(v);
  }
  function pan(deltaX, deltaY) {
    const elem = domElement;
    const position = camera.position;
    offset.copy(position).sub(target);
    let targetDistance = offset.length();
    targetDistance *= Math.tan(((camera.fov / 2) * Math.PI) / 180);
    panLeft((2 * deltaX * targetDistance) / elem.clientHeight, camera.matrix);
    panUp((2 * deltaY * targetDistance) / elem.clientHeight, camera.matrix);
  }

  function onPointerDown(e) {
    if (e.button === 0) {
      state = STATE.ROTATE;
      rotateStart.set(e.clientX, e.clientY);
    } else if (e.button === 2) {
      state = STATE.PAN;
      panStart.set(e.clientX, e.clientY);
    }
    domElement.addEventListener("pointermove", onPointerMove);
    domElement.addEventListener("pointerup", onPointerUp);
  }

  function onPointerMove(e) {
    if (state === STATE.ROTATE) {
      rotateEnd.set(e.clientX, e.clientY);
      rotateDelta.subVectors(rotateEnd, rotateStart).multiplyScalar(rotateSpeed);
      const el = domElement;
      rotateLeft((2 * Math.PI * rotateDelta.x) / el.clientHeight);
      rotateUp((2 * Math.PI * rotateDelta.y) / el.clientHeight);
      rotateStart.copy(rotateEnd);
    } else if (state === STATE.PAN) {
      panEnd.set(e.clientX, e.clientY);
      panDelta.subVectors(panEnd, panStart).multiplyScalar(panSpeed);
      pan(panDelta.x, panDelta.y);
      panStart.copy(panEnd);
    }
  }

  function onPointerUp() {
    state = STATE.NONE;
    domElement.removeEventListener("pointermove", onPointerMove);
    domElement.removeEventListener("pointerup", onPointerUp);
  }

  function onWheel(e) {
    e.preventDefault();
    const dollyFactor = e.deltaY < 0 ? getZoomScale() : 1 / getZoomScale();

    // --- Zoom toward cursor ---
    // Find the world-space point under the cursor by casting a ray from the camera
    // and intersecting it with the view-plane through the current orbit target.
    const rect = domElement.getBoundingClientRect();
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    // Ray from camera through cursor pixel
    const cursorRayDir = new THREE.Vector3(ndcX, ndcY, 0.5)
      .unproject(camera)
      .sub(camera.position)
      .normalize();

    // Current distance and how much the camera will move radially
    const currentRadius = camera.position.distanceTo(target);
    const newRadius = Math.max(minDistance, Math.min(maxDistance, currentRadius * dollyFactor));
    const radiusDelta = currentRadius - newRadius; // positive = zooming in

    // Shift the orbit target toward the cursor so the cursor stays fixed
    panOffset.addScaledVector(cursorRayDir, radiusDelta);
    scale = dollyFactor;
  }

  function onContextMenu(e) {
    e.preventDefault();
  }

  domElement.addEventListener("pointerdown", onPointerDown);
  domElement.addEventListener("wheel", onWheel, { passive: false });
  domElement.addEventListener("contextmenu", onContextMenu);

  function update() {
    offset.copy(camera.position).sub(target);
    spherical.setFromVector3(offset);

    spherical.theta += sphericalDelta.theta;
    spherical.phi += sphericalDelta.phi;
    spherical.phi = Math.max(minPolarAngle, Math.min(maxPolarAngle, spherical.phi));
    spherical.makeSafe();
    spherical.radius *= scale;
    spherical.radius = Math.max(minDistance, Math.min(maxDistance, spherical.radius));

    target.add(panOffset);
    offset.setFromSpherical(spherical);
    camera.position.copy(target).add(offset);
    camera.lookAt(target);

    // Zero out deltas immediately — no damping/momentum after release
    sphericalDelta.theta = 0;
    sphericalDelta.phi = 0;
    panOffset.set(0, 0, 0);
    scale = 1;

    return true;
  }

  function dispose() {
    domElement.removeEventListener("pointerdown", onPointerDown);
    domElement.removeEventListener("wheel", onWheel);
    domElement.removeEventListener("contextmenu", onContextMenu);
    domElement.removeEventListener("pointermove", onPointerMove);
    domElement.removeEventListener("pointerup", onPointerUp);
  }

  return { update, dispose, target };
}

// ---------- Styles ----------
const styles = {
  app: {
    display: "flex",
    flexDirection: "column",
    height: "100vh",
    width: "100%",
    background: "#14171c",
    color: "#e7e5dd",
    fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
    overflow: "hidden",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "12px 20px",
    borderBottom: "1px solid #262b33",
    background: "#181c22",
    flexShrink: 0,
  },
  headerLeft: { display: "flex", alignItems: "center", gap: 10 },
  logoMark: {
    width: 30,
    height: 30,
    borderRadius: 7,
    background: "#1d9e75",
    color: "#04342c",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 17,
    fontWeight: 600,
  },
  title: { fontSize: 14.5, fontWeight: 500, lineHeight: 1.2, color: "#f3f1ea" },
  subtitle: { fontSize: 11.5, color: "#8b9099", lineHeight: 1.3 },
  headerRight: {},
  fileBadge: {
    fontSize: 12,
    color: "#a8d9c4",
    background: "#15291f",
    border: "1px solid #234433",
    padding: "5px 10px",
    borderRadius: 6,
  },
  body: { display: "flex", flex: 1, minHeight: 0 },
  sidebar: {
    width: 280,
    flexShrink: 0,
    borderRight: "1px solid #262b33",
    background: "#15181d",
    padding: 16,
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: 14,
  },
  uploadZone: {
    border: "1.5px dashed #354050",
    borderRadius: 10,
    padding: "22px 14px",
    textAlign: "center",
    cursor: "pointer",
    transition: "border-color 0.15s",
  },
  uploadIcon: { fontSize: 20, color: "#5dcaa5", marginBottom: 6 },
  uploadText: { fontSize: 13, fontWeight: 500, color: "#e7e5dd" },
  uploadSubtext: { fontSize: 11, color: "#767c87", marginTop: 4 },
  statusBox: (kind) => ({
    fontSize: 12.5,
    padding: "10px 12px",
    borderRadius: 8,
    lineHeight: 1.5,
    background: kind === "error" ? "#2a1717" : kind === "warning" ? "#2a2113" : kind === "success" ? "#15291f" : "#182030",
    border: `1px solid ${kind === "error" ? "#4a2424" : kind === "warning" ? "#4a3a1a" : kind === "success" ? "#234433" : "#27344a"}`,
    color: kind === "error" ? "#f0a3a3" : kind === "warning" ? "#f2c876" : kind === "success" ? "#a8d9c4" : "#9cc0e8",
  }),
  link: { color: "#7fb8e8", textDecoration: "underline" },
  demoButton: {
    fontSize: 12.5,
    padding: "8px 10px",
    borderRadius: 7,
    border: "1px solid #2c323c",
    background: "#1b1f26",
    color: "#c5c9d0",
    cursor: "pointer",
  },
  centraliseBtn: {
    fontSize: 12.5,
    padding: "9px 10px",
    borderRadius: 7,
    border: "1px solid #234433",
    background: "#15291f",
    color: "#5dcaa5",
    cursor: "pointer",
    fontWeight: 500,
    width: "100%",
    textAlign: "center",
  },
  sectionLabel: {
    fontSize: 11,
    textTransform: "uppercase",
    letterSpacing: "0.06em",
    color: "#666c76",
    marginTop: 4,
    marginBottom: -4,
  },
  viewGrid: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 },
  viewBtn: {
    fontSize: 12,
    padding: "7px 0",
    borderRadius: 6,
    border: "1px solid #2c323c",
    background: "#1b1f26",
    color: "#c5c9d0",
    cursor: "pointer",
  },
  checkRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    fontSize: 12.5,
    color: "#c5c9d0",
    cursor: "pointer",
    padding: "3px 0",
  },
  layerList: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    maxHeight: 220,
    overflowY: "auto",
    paddingRight: 4,
  },
  elevTag: {
    fontSize: 9.5,
    fontWeight: 600,
    color: "#04342c",
    background: "#5dcaa5",
    borderRadius: 4,
    padding: "1px 5px",
  },
  statsBox: {
    marginTop: 4,
    padding: "10px 12px",
    background: "#1b1f26",
    border: "1px solid #262b33",
    borderRadius: 8,
    display: "flex",
    flexDirection: "column",
    gap: 4,
  },
  statRow: {
    display: "flex",
    justifyContent: "space-between",
    fontSize: 11.5,
    color: "#8b9099",
  },
  viewport: { flex: 1, position: "relative", minWidth: 0 },
  canvasMount: { width: "100%", height: "100%" },
  hint: {
    position: "absolute",
    bottom: 14,
    left: "50%",
    transform: "translateX(-50%)",
    fontSize: 11.5,
    color: "#6b7178",
    background: "rgba(21,24,29,0.75)",
    padding: "5px 12px",
    borderRadius: 20,
    border: "1px solid #262b33",
    pointerEvents: "none",
  },
};
