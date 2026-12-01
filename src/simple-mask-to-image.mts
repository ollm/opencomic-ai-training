import p from 'path';
import fs from 'fs';
import os from 'os';
import sharp from 'sharp';
import cliProgress from 'cli-progress';
import {styleText} from 'node:util';

sharp.concurrency(os.cpus().length);

function getArg(arg: string): string | null
{
	const index = process.argv.indexOf(arg);
	if(index === -1) return null;

	const value = process.argv[index + 1];
	if(!value || value.startsWith('--')) return null;

	return value;
}

function resolve(path: string): string
{
	if(!p.isAbsolute(path))
	{
		if(typeof module !== 'undefined')
			path = p.resolve(module?.parent?.path ?? '', '../', path);
		else
			path = p.resolve(import.meta?.dirname ?? '', '../', path);
	}

	return p.normalize(path);
}

function getImagePath(path: string): string | null
{
	if(fs.existsSync(path))
		return path;

	const originalExt = p.extname(path);
	const pathWithoutExt = path.slice(0, -originalExt.length);

	const testExt = ['.png', '.jpg', '.jpeg', '.webp', '.tiff', '.gif'];

	for(const ext of testExt)
	{
		if(originalExt === ext)
			continue;

		const testPath = pathWithoutExt + ext;

		if(fs.existsSync(testPath))
			return testPath;
	}

	return path;
}

function clamp(value: number, min: number, max: number): number
{
	return Math.min(Math.max(value, min), max);
}

async function calculateDiffMask(width: number, height: number, cleanPath: string, degradedPath: string): Promise<Buffer>
{
	const cleanBuffer = await sharp(cleanPath).grayscale().extractChannel(0).raw().toBuffer();
	const degradedBuffer = await sharp(degradedPath).grayscale().extractChannel(0).raw().toBuffer();

	const diff = Buffer.alloc(width * height);

	for(let i = 0; i < diff.length; i++)
	{
		diff[i] = Math.abs(cleanBuffer[i] - degradedBuffer[i]);
	}

	return diff;
}

function hasLargeImageDifference(diff: Buffer, diffThreshold: number, minimumDiffRatio: number): boolean
{
	let differentPixels = 0;

	for(const value of diff)
	{
		if(value >= diffThreshold)
			differentPixels++;
	}

	return differentPixels / diff.length >= minimumDiffRatio;
}

function getMaskCores(mask: Buffer, width: number, height: number): {tones: number[]; pixels: Buffer}
{
	const coreSize = 3;
	const horizontalRuns = new Uint8Array(mask.length);
	const corePixels = Buffer.alloc(mask.length, 255);
	const toneLookup = Buffer.alloc(255);

	for(let y = 0; y < height; y++)
	{
		for(let x = width - 1; x >= 0; x--)
		{
			const index = y * width + x;

			if(x === width - 1 || mask[index] !== mask[index + 1])
				horizontalRuns[index] = 1;
			else
				horizontalRuns[index] = Math.min(coreSize, horizontalRuns[index + 1] + 1);
		}
	}

	for(let y = 0; y <= height - coreSize; y++)
	{
		for(let x = 0; x <= width - coreSize; x++)
		{
			const index = y * width + x;
			const tone = mask[index];

			if(tone === 255 || horizontalRuns[index] < coreSize)
				continue;

			let isToneCore = true;

			for(let offsetY = 1; offsetY < coreSize; offsetY++)
			{
				const rowIndex = index + offsetY * width;

				if(mask[rowIndex] !== tone || horizontalRuns[rowIndex] < coreSize)
				{
					isToneCore = false;
					break;
				}
			}

			if(!isToneCore)
				continue;

			toneLookup[tone] = 1;
		}
	}

	const tones: number[] = [];

	for(let tone = 0; tone < toneLookup.length; tone++)
	{
		if(toneLookup[tone] === 1)
			tones.push(tone);
	}

	if(tones.length === 0)
		return {tones, pixels: corePixels};

	const toneRangeLookup = Buffer.alloc(255);

	for(let value = 0; value < toneRangeLookup.length; value++)
	{
		let nearestTone = tones[0];
		let nearestDistance = Math.abs(value - nearestTone);

		for(let toneIndex = 1; toneIndex < tones.length; toneIndex++)
		{
			const tone = tones[toneIndex];
			const distance = Math.abs(value - tone);

			if(distance < nearestDistance)
			{
				nearestTone = tone;
				nearestDistance = distance;
			}
		}

		toneRangeLookup[value] = nearestTone;
	}

	const classifiedMask = Buffer.alloc(mask.length, 255);

	for(let i = 0; i < mask.length; i++)
	{
		if(mask[i] !== 255)
			classifiedMask[i] = toneRangeLookup[mask[i]];
	}

	horizontalRuns.fill(0);

	for(let y = 0; y < height; y++)
	{
		for(let x = width - 1; x >= 0; x--)
		{
			const index = y * width + x;

			if(x === width - 1 || classifiedMask[index] !== classifiedMask[index + 1])
				horizontalRuns[index] = 1;
			else
				horizontalRuns[index] = Math.min(coreSize, horizontalRuns[index + 1] + 1);
		}
	}

	for(let y = 0; y <= height - coreSize; y++)
	{
		for(let x = 0; x <= width - coreSize; x++)
		{
			const index = y * width + x;
			const tone = classifiedMask[index];

			if(tone === 255 || horizontalRuns[index] < coreSize)
				continue;

			let isToneCore = true;

			for(let offsetY = 1; offsetY < coreSize; offsetY++)
			{
				const rowIndex = index + offsetY * width;

				if(classifiedMask[rowIndex] !== tone || horizontalRuns[rowIndex] < coreSize)
				{
					isToneCore = false;
					break;
				}
			}

			if(!isToneCore)
				continue;

			for(let offsetY = 0; offsetY < coreSize; offsetY++)
			{
				for(let offsetX = 0; offsetX < coreSize; offsetX++)
					corePixels[(y + offsetY) * width + x + offsetX] = tone;
			}
		}
	}

	return {tones, pixels: corePixels};
}

function fillEnclosedMaskHoles(mask: Buffer, objectLabels: Int32Array, objectTones: number[], width: number, height: number, maximumHoleSize: number): Buffer
{
	const closedMask = Buffer.from(mask);
	const visited = Buffer.alloc(mask.length);
	const inComponent = Buffer.alloc(mask.length);
	const fillVisited = Buffer.alloc(mask.length);
	const componentQueue = new Int32Array(mask.length);
	const fillQueue = new Int32Array(mask.length);

	for(let start = 0; start < mask.length; start++)
	{
		if(closedMask[start] !== 255 || visited[start] === 1)
			continue;

		let componentEnd = 0;
		let touchesImageEdge = false;
		componentQueue[componentEnd++] = start;
		visited[start] = 1;
		inComponent[start] = 1;

		for(let componentStart = 0; componentStart < componentEnd; componentStart++)
		{
			const index = componentQueue[componentStart];
			const x = index % width;
			const y = Math.floor(index / width);

			if(x === 0 || x === width - 1 || y === 0 || y === height - 1)
				touchesImageEdge = true;

			for(let offsetY = -1; offsetY <= 1; offsetY++)
			{
				for(let offsetX = -1; offsetX <= 1; offsetX++)
				{
					if(Math.abs(offsetX) + Math.abs(offsetY) !== 1)
						continue;

					const neighborX = x + offsetX;
					const neighborY = y + offsetY;

					if(neighborX < 0 || neighborX >= width || neighborY < 0 || neighborY >= height)
						continue;

					const neighbor = neighborY * width + neighborX;

					if(closedMask[neighbor] !== 255 || visited[neighbor] === 1)
						continue;

					visited[neighbor] = 1;
					inComponent[neighbor] = 1;
					componentQueue[componentEnd++] = neighbor;
				}
			}
		}

		if(touchesImageEdge || componentEnd > maximumHoleSize)
		{
			for(let componentIndex = 0; componentIndex < componentEnd; componentIndex++)
				inComponent[componentQueue[componentIndex]] = 0;

			continue;
		}

		let fillEnd = 0;

		for(let componentIndex = 0; componentIndex < componentEnd; componentIndex++)
		{
			const index = componentQueue[componentIndex];
			const x = index % width;
			const y = Math.floor(index / width);

			for(let offsetY = -1; offsetY <= 1; offsetY++)
			{
				for(let offsetX = -1; offsetX <= 1; offsetX++)
				{
					if(Math.abs(offsetX) + Math.abs(offsetY) !== 1)
						continue;

					const neighborX = x + offsetX;
					const neighborY = y + offsetY;

					if(neighborX < 0 || neighborX >= width || neighborY < 0 || neighborY >= height)
						continue;

					const neighbor = neighborY * width + neighborX;

					const objectId = objectLabels[neighbor];

					if(inComponent[neighbor] === 1 || objectId === 0 || fillVisited[index] === 1)
						continue;

					objectLabels[index] = objectId;
					closedMask[index] = objectTones[objectId];
					fillVisited[index] = 1;
					fillQueue[fillEnd++] = index;
				}
			}
		}

		for(let fillStart = 0; fillStart < fillEnd; fillStart++)
		{
			const index = fillQueue[fillStart];
			const x = index % width;
			const y = Math.floor(index / width);

			for(let offsetY = -1; offsetY <= 1; offsetY++)
			{
				for(let offsetX = -1; offsetX <= 1; offsetX++)
				{
					if(Math.abs(offsetX) + Math.abs(offsetY) !== 1)
						continue;

					const neighborX = x + offsetX;
					const neighborY = y + offsetY;

					if(neighborX < 0 || neighborX >= width || neighborY < 0 || neighborY >= height)
						continue;

					const neighbor = neighborY * width + neighborX;

					if(inComponent[neighbor] === 0 || fillVisited[neighbor] === 1)
						continue;

					objectLabels[neighbor] = objectLabels[index];
					closedMask[neighbor] = objectTones[objectLabels[index]];
					fillVisited[neighbor] = 1;
					fillQueue[fillEnd++] = neighbor;
				}
			}
		}

		for(let componentIndex = 0; componentIndex < componentEnd; componentIndex++)
		{
			const index = componentQueue[componentIndex];
			inComponent[index] = 0;
			fillVisited[index] = 0;
		}
	}

	return closedMask;
}

function removeSmallMaskObjects(mask: Buffer, objectLabels: Int32Array, minimumObjectSize: number, width: number, height: number): Buffer
{
	const filteredMask = Buffer.from(mask);
	const visited = Buffer.alloc(mask.length);
	const componentQueue = new Int32Array(mask.length);

	for(let start = 0; start < mask.length; start++)
	{
		const tone = filteredMask[start];

		if(tone === 255 || visited[start] === 1)
			continue;

		let componentEnd = 0;
		let touchesImageEdge = false;
		componentQueue[componentEnd++] = start;
		visited[start] = 1;

		for(let componentStart = 0; componentStart < componentEnd; componentStart++)
		{
			const index = componentQueue[componentStart];
			const x = index % width;
			const y = Math.floor(index / width);

			if(x === 0 || x === width - 1 || y === 0 || y === height - 1)
				touchesImageEdge = true;

			for(let offsetY = -1; offsetY <= 1; offsetY++)
			{
				for(let offsetX = -1; offsetX <= 1; offsetX++)
				{
					if(Math.abs(offsetX) + Math.abs(offsetY) !== 1)
						continue;

					const neighborX = x + offsetX;
					const neighborY = y + offsetY;

					if(neighborX < 0 || neighborX >= width || neighborY < 0 || neighborY >= height)
						continue;

					const neighbor = neighborY * width + neighborX;

					if(filteredMask[neighbor] !== tone || visited[neighbor] === 1)
						continue;

					visited[neighbor] = 1;
					componentQueue[componentEnd++] = neighbor;
				}
			}
		}

		if(touchesImageEdge || componentEnd >= minimumObjectSize)
			continue;

		for(let componentIndex = 0; componentIndex < componentEnd; componentIndex++)
		{
			const index = componentQueue[componentIndex];
			filteredMask[index] = 255;
			objectLabels[index] = 0;
		}
	}

	return filteredMask;
}

function expandMask(mask: Buffer, diff: Buffer, width: number, height: number, diffThreshold: number, maskTones: number[], coreMask: Buffer): Buffer
{
	if(maskTones.length === 0)
		return Buffer.from(mask);

	const exactToneLookup = Buffer.alloc(256);

	for(const tone of maskTones)
		exactToneLookup[tone] = 1;

	const objectLabels = new Int32Array(mask.length);
	const objectTones = [255];
	const queue = new Int32Array(mask.length);
	let objectCount = 0;
	let queueEnd = 0;

	for(let start = 0; start < mask.length; start++)
	{
		const tone = coreMask[start];

		if(tone === 255 || exactToneLookup[tone] !== 1 || objectLabels[start] !== 0)
			continue;

		const objectId = ++objectCount;
		objectTones[objectId] = tone;
		queueEnd = 0;
		queue[queueEnd++] = start;
		objectLabels[start] = objectId;

		for(let queueStart = 0; queueStart < queueEnd; queueStart++)
		{
			const index = queue[queueStart];
			const x = index % width;
			const y = Math.floor(index / width);

			for(let offsetY = -1; offsetY <= 1; offsetY++)
			{
				for(let offsetX = -1; offsetX <= 1; offsetX++)
				{
					if(offsetX === 0 && offsetY === 0)
						continue;

					const neighborX = x + offsetX;
					const neighborY = y + offsetY;

					if(neighborX < 0 || neighborX >= width || neighborY < 0 || neighborY >= height)
						continue;

					const neighbor = neighborY * width + neighborX;

					if(coreMask[neighbor] !== tone || objectLabels[neighbor] !== 0)
						continue;

					objectLabels[neighbor] = objectId;
					queue[queueEnd++] = neighbor;
				}
			}
		}

	}

	const expandedMask = Buffer.alloc(mask.length, 255);
	const candidate = Buffer.alloc(mask.length);

	for(let i = 0; i < mask.length; i++)
	{
		if(mask[i] === 255 && diff[i] >= diffThreshold)
			candidate[i] = 1;
	}

	queueEnd = 0;

	for(let i = 0; i < mask.length; i++)
	{
		const objectId = objectLabels[i];

		if(objectId !== 0)
		{
			expandedMask[i] = objectTones[objectId];
			queue[queueEnd++] = i;
		}
	}

	for(let queueStart = 0; queueStart < queueEnd; queueStart++)
	{
		const index = queue[queueStart];
		const x = index % width;
		const y = Math.floor(index / width);

		for(let offsetY = -1; offsetY <= 1; offsetY++)
		{
			for(let offsetX = -1; offsetX <= 1; offsetX++)
			{
				if(offsetX === 0 && offsetY === 0)
					continue;

				const neighborX = x + offsetX;
				const neighborY = y + offsetY;

				if(neighborX < 0 || neighborX >= width || neighborY < 0 || neighborY >= height)
					continue;

				const neighbor = neighborY * width + neighborX;

				if(objectLabels[neighbor] !== 0 || (mask[neighbor] === 255 && candidate[neighbor] === 0))
					continue;

				objectLabels[neighbor] = objectLabels[index];
				expandedMask[neighbor] = objectTones[objectLabels[index]];
				queue[queueEnd++] = neighbor;
			}
		}
	}

	const assignedObjects = objectLabels;

	let processedMask = fillEnclosedMaskHoles(expandedMask, assignedObjects, objectTones, width, height, maximumHoleSize);
	processedMask = removeSmallMaskObjects(processedMask, assignedObjects, minimumMaskObjectSize, width, height);
	processedMask = fillEnclosedMaskHoles(processedMask, assignedObjects, objectTones, width, height, maximumHoleSize);

	return processedMask;
}

const dataset = resolve(getArg('--dataset') || '');
let start = parseInt(getArg('--start') || '0', 10);
const max = parseInt(getArg('--max') || '0', 10);
const diffThresholdArg = getArg('--diff-threshold');
// const diffThreshold = diffThresholdArg === null ? 20 : Number(diffThresholdArg);
const diffThreshold = diffThresholdArg === null ? 1 : Number(diffThresholdArg);
const disableMaskExpansion = process.argv.includes('--no-mask-expansion');
const diffBlurSigma = 2;
const minimumMaskObjectSizeArg = getArg('--minimum-mask-object-size');
const minimumMaskObjectSize = minimumMaskObjectSizeArg === null ? 9 : Number(minimumMaskObjectSizeArg);
const maximumHoleSizeArg = getArg('--maximum-hole-size');
const maximumHoleSize = maximumHoleSizeArg === null ? 50 : Number(maximumHoleSizeArg);
const minimumEmptyMaskDiffRatio = 0.1;

if(!Number.isInteger(diffThreshold) || diffThreshold < 1 || diffThreshold > 255)
{
	console.error('--diff-threshold must be an integer between 1 and 255.');
	process.exit(1);
}

if(!Number.isInteger(minimumMaskObjectSize) || minimumMaskObjectSize < 1)
{
	console.error('--minimum-mask-object-size must be a positive integer.');
	process.exit(1);
}

if(!Number.isInteger(maximumHoleSize) || maximumHoleSize < 1)
{
	console.error('--maximum-hole-size must be a positive integer.');
	process.exit(1);
}

const inputClean = p.join(dataset, 'clean');
const inputMask = p.join(dataset, 'mask');
const inputCleanWithKrita = p.join(dataset, 'clean-with-krita');

if(!dataset || !fs.existsSync(inputClean) || !fs.existsSync(inputCleanWithKrita) || !fs.existsSync(inputMask))
{
	console.log(`
	Usage:
	  npm run prepare && node ./dist/simple-mask-to-image.mjs --dataset ./datasets/opencomic-ai-descreen-mask

	Arguments:
	  --dataset: Path to the dataset directory containing 'clean', 'degraded' and 'mask' subdirectories (must exist).
	  --start: Index of the first file to process (default: 0).
	  --max: Maximum number of files to process from the starting index (default: all).
	  --diff-threshold: Minimum smoothed absolute clean/degraded grayscale difference (default: 20; range: 1-255).
	  --minimum-mask-object-size: Minimum number of connected mask pixels to keep (default: 9).
	  --maximum-hole-size: Maximum number of enclosed white pixels to fill (default: 50).
	  --no-mask-expansion: Use the original mask without expanding it (default: expansion enabled).
	`);

	process.exit(1);
}

// Progress Bar
const progressBar = new cliProgress.SingleBar({
	format: [
		// Title
		styleText(['bold', 'whiteBright'], 'Processing Images'),
		`| ${styleText(['bold', 'greenBright'], '{bar}')}`,
		`| ${styleText(['bold', 'greenBright'], '{percentage}%')}`,
		// Clean images
		`| ${styleText(['bold', 'greenBright'], '{value}')}/${styleText(['bold', 'cyanBright'], '{total}')} Images`,
	].join(' '),
	barCompleteChar: '\u2588',
	barIncompleteChar: '\u2591',
	hideCursor: true,
});

const outputClean = p.join(dataset, 'esrgan', 'clean');
const outputDegraded = p.join(dataset, 'esrgan', 'degraded');

if(!fs.existsSync(outputClean))
	fs.mkdirSync(outputClean, {recursive: true});

if(!fs.existsSync(outputDegraded))
	fs.mkdirSync(outputDegraded, {recursive: true});

const files = fs.readdirSync(inputCleanWithKrita).sort();

if(start === 0)
{
	const existsFiles = new Set(fs.readdirSync(outputClean));
	let highestExistingIndex = -1;

	for(let i = 0; i < files.length; i++)
	{
		const filename = `${p.basename(files[i], p.extname(files[i]))}.png`;

		if(existsFiles.has(filename))
			highestExistingIndex = i;
	}

	if(highestExistingIndex >= 0)
		start = Math.max(0, highestExistingIndex - 10);

	console.log(`Starting from index: ${start}`);
}

// Start Progress Bar
progressBar.start(files.length, 0);

let processed = 0;

for(let i = start; i < files.length && (max === 0 || processed < max); i++)
{
	const file = files[i];
	const cleanPath = getImagePath(p.join(inputClean, file))!;
	const maskPath = getImagePath(p.join(inputMask, file))!;
	const cleanWithKritaPath = getImagePath(p.join(inputCleanWithKrita, file))!;

	const filename = p.basename(file, p.extname(file));

	const outputCleanPath = p.join(outputClean, `${filename}.png`);
	const outputDegradedPath = p.join(outputDegraded, `${filename}.png`);
	const diffMaskPath = p.join(outputClean, `${filename}_diff.png`);

	const input = await sharp(cleanWithKritaPath);
	const metadata = await input.metadata();
	const width = metadata.width!;
	const height = metadata.height!;

	const [cleanMetadata, maskMetadata] = await Promise.all([
		sharp(cleanPath).metadata(),
		sharp(maskPath).metadata()
	]);

	if(cleanMetadata.width !== width || cleanMetadata.height !== height || maskMetadata.width !== width || maskMetadata.height !== height)
		throw new Error(`Image dimensions do not match for "${file}"`);

	const gray = await input.grayscale().extractChannel(0).raw().toBuffer();
	const originalMask = await sharp(maskPath).grayscale().extractChannel(0).raw().toBuffer();

	const diffMask = await calculateDiffMask(width, height, cleanPath, cleanWithKritaPath);
	const smoothedDiffMask = await sharp(diffMask, {raw: {width, height, channels: 1}})
		.blur(diffBlurSigma)
		.extractChannel(0)
		.raw()
		.toBuffer();

	if(originalMask.every(value => value === 255) && hasLargeImageDifference(smoothedDiffMask, diffThreshold, minimumEmptyMaskDiffRatio))
	{
		console.warn(`Skipping "${file}": mask is empty and clean/degraded differ in at least ${minimumEmptyMaskDiffRatio * 100}% of pixels.`);
		progressBar.update(i + 1);
		processed++;
		continue;
	}

	const maskCores = getMaskCores(originalMask, width, height);
	const mask = disableMaskExpansion
		? originalMask
		: expandMask(originalMask, smoothedDiffMask, width, height, diffThreshold, maskCores.tones, maskCores.pixels);
	const rgbClean = Buffer.alloc(width * height * 3);
	const rgbDegraded = Buffer.alloc(width * height * 3);

	for(let i = 0; i < gray.length; i++)
	{
		const offset = i * 3;
		rgbClean[offset] = gray[i];
		rgbClean[offset + 1] = mask[i];
		rgbClean[offset + 2] = gray[i];
		rgbDegraded[offset] = gray[i];
		rgbDegraded[offset + 1] = 255;
		rgbDegraded[offset + 2] = gray[i];
	}

	// Only for debugging purposes
	// await sharp(diffMask, {raw: {width, height, channels: 1}}).png().toFile(diffMaskPath);

	await sharp(rgbClean, {raw: {width, height, channels: 3}}).png({compressionLevel: 9}).toFile(outputCleanPath);
	await sharp(rgbDegraded, {raw: {width, height, channels: 3}}).png({compressionLevel: 9}).toFile(outputDegradedPath);

	progressBar.update(i + 1);
	processed++;

	// process.exit(0);
}

progressBar.stop();