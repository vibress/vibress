const fs = require("node:fs");
const path = require("node:path");

let JSZip;
try {
  JSZip = require("jszip");
} catch {
  try {
    const jszipPath = require.resolve("jszip", {
      paths: [
        path.resolve(__dirname, "../packages/theme-core"),
        path.resolve(__dirname, "../apps/api"),
      ],
    });
    JSZip = require(jszipPath);
  } catch (err) {
    console.error("Could not resolve jszip:", err.message);
  }
}

const DETERMINISTIC_DATE = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

function parseCliArgs(argv) {
  let themeDir = path.resolve(__dirname, "../content/theme-starter");
  let outputPath = path.resolve(__dirname, "../content/vibress-theme-starter.zip");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--output" || arg === "-o") && argv[i + 1]) {
      outputPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--output=")) {
      outputPath = path.resolve(arg.slice("--output=".length));
    } else if (arg === "--theme-dir" && argv[i + 1]) {
      themeDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--theme-dir=")) {
      themeDir = path.resolve(arg.slice("--theme-dir=".length));
    }
  }

  return { themeDir, outputPath };
}

async function packStarterTheme(options = {}) {
  const themeDir = options.themeDir
    ? path.resolve(options.themeDir)
    : path.resolve(__dirname, "../content/theme-starter");
  const outputPath = options.outputPath
    ? path.resolve(options.outputPath)
    : path.resolve(__dirname, "../content/vibress-theme-starter.zip");

  const zip = new JSZip();

  function addDir(dir, prefix = "") {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        addDir(fullPath, relPath);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(fullPath);
        zip.file(relPath, content, {
          date: DETERMINISTIC_DATE,
          createFolders: false,
        });
      }
    }
  }

  addDir(themeDir);

  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  return { outputPath, buffer };
}

if (require.main === module) {
  const { themeDir, outputPath } = parseCliArgs(process.argv.slice(2));
  packStarterTheme({ themeDir, outputPath })
    .then(({ outputPath: writtenPath, buffer }) => {
      console.log(
        `Successfully packed starter theme to ${writtenPath} (${buffer.length} bytes)`,
      );
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}

module.exports = {
  DETERMINISTIC_DATE,
  packStarterTheme,
};
