import * as path from 'path';
import dotenv from 'dotenv';
// Load environment variables from .env file if present
dotenv.config();
import fs from 'fs-extra';
import { exiftool, ExifDateTime, ExifDate } from 'exiftool-vendored';
import * as os from 'os';
const fetch = require('node-fetch');

async function getAllFiles(dir: string): Promise<string[]> {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    const files = await Promise.all(dirents.map(async (dirent: fs.Dirent) => {
        const res = path.resolve(dir, dirent.name);
        if (dirent.isDirectory()) {
            return getAllFiles(res);
        } else {
            return [res];
        }
    }));
    return Array.prototype.concat(...files);
}

function pad(n: number) {
    return n < 10 ? '0' + n : '' + n;
}

async function reverseGeocode(lat: number, lon: number): Promise<string | null> {
    // Requires GOOGLE_MAPS_API_KEY in environment variables
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey) {
        console.error('GOOGLE_MAPS_API_KEY not set in environment variables.');
        return null;
    }
    const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lon}&key=${apiKey}`;
    try {
        const res = await fetch(url);
        if (!res.ok) {
            console.error('Google Maps API error:', res.status, res.statusText);
            return null;
        }
        const data = await res.json();
        if (data.status !== 'OK' || !data.results || !data.results.length) {
            return null;
        }

        // console.log(JSON.stringify(data))
        // Find the most detailed result (usually the first)
        const result = data.results[0];
        if (!result || !result.address_components) return null;
        const getComponent = (type: string) => {
            const comp = result.address_components.find((c: any) => c.types.includes(type));
            return comp ? comp.long_name : '';
        };
        const country = getComponent('country');
        const admin1 = getComponent('administrative_area_level_1');
        const admin2 = getComponent('administrative_area_level_2');
        const locality = getComponent('locality');
        const parts = [country, admin1, admin2, locality].filter(Boolean);
        if (parts.length > 0) {
            return parts.join('_');
        }
        // Fallback: return formatted address
        return result.formatted_address || null;
    } catch (err) {
        console.error('Error in reverseGeocode:', err);
        return null;
    }
}

async function moveFileWithMetadata(file: string, outputDir: string, failedFiles: string[]) {
    try {
        const metadata = await exiftool.read(file);
        let date: Date | undefined;
        function toDate(val: string | number | ExifDateTime | ExifDate | undefined): Date | undefined {
            if (!val) return undefined;
            if (typeof val === 'string' || typeof val === 'number') return new Date(val);
            if (typeof (val as any).toDate === 'function') return (val as any).toDate();
            return undefined;
        }
        date = toDate(metadata.DateTimeOriginal) || toDate(metadata.CreateDate) || toDate(metadata.ModifyDate);
        // If no date from metadata, use file stats
        if (!date || isNaN(date.getTime())) {
            try {
                const stats = fs.statSync(file);
                date = stats.birthtime && !isNaN(stats.birthtime.getTime()) ? stats.birthtime :
                    stats.mtime && !isNaN(stats.mtime.getTime()) ? stats.mtime :
                        stats.ctime && !isNaN(stats.ctime.getTime()) ? stats.ctime :
                            stats.atime && !isNaN(stats.atime.getTime()) ? stats.atime : undefined;
            } catch (e) {
                // ignore
            }
        }
        let year = 'unknown', month = 'unknown', day = 'unknown';
        if (date && !isNaN(date.getTime())) {
            year = String(date.getFullYear());
            month = pad(date.getMonth() + 1);
            day = pad(date.getDate());
        }
        let location =
            metadata.City?.toString().trim() ||
            (metadata['Sub-location']?.toString().trim()) ||
            metadata.Location?.toString().trim() ||
            metadata.State?.toString().trim() ||
            metadata.Country?.toString().trim() ||
            '';
        if (!location) {
            if (metadata.GPSLongitude != null && metadata.GPSLatitude != null) {
                // Try reverse geocoding
                const city = await reverseGeocode(Number(metadata.GPSLatitude), Number(metadata.GPSLongitude));
                if (city) {
                    location = city;
                } else {
                    location = `${metadata.GPSLatitude}_${metadata.GPSLongitude}`;
                }
            } else {
                location = 'unknown';
            }
        }
        // Remove problematic path characters and normalize
        location = location.replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, '_').toLowerCase();
        const yearMonthDay = `${year}_${month}_${day}`;
        // If location is 'unknown' or empty, do not create a location folder
        const destDir = (!location || location === 'unknown')
            ? path.join(outputDir, yearMonthDay)
            : path.join(outputDir, yearMonthDay, location);
        await fs.ensureDir(destDir);
        const origName = path.basename(file);
        const ext = path.extname(origName);
        const base = path.basename(origName, ext);
        let destPath = path.join(destDir, origName);
        let counter = 1;
        while (await fs.pathExists(destPath)) {
            destPath = path.join(destDir, `${base}_${counter}${ext}`);
            counter++;
        }
        await fs.copy(file, destPath, { overwrite: false });
    } catch (err) {
        console.error(`Failed to move ${file}:`, err);
        failedFiles.push(file);
    }
}

async function main(inputDir: string, outputDir: string) {
    const files = await getAllFiles(inputDir);
    const total = files.length;
    console.log(`Found ${total} files to process.`);
    const concurrency = Math.max(2, os.cpus().length);
    let idx = 0;
    let processed = 0;
    const logEvery = Math.max(1, Math.floor(total / 20)); // log every 5% or at least every file
    const failedFiles: string[] = [];
    async function worker() {
        while (true) {
            const i = idx++;
            if (i >= files.length) break;
            await moveFileWithMetadata(files[i], outputDir, failedFiles);
            const done = ++processed;
            if (done % logEvery === 0 || done === total) {
                console.log(`Progress: ${done}/${total} files processed (${((done / total) * 100).toFixed(1)}%)`);
            }
        }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    await exiftool.end();
    // Rename each date folder to include the first subfolder's name, if any
    const dateFolders = await fs.readdir(outputDir, { withFileTypes: true });
    for (const dateDirent of dateFolders) {
        if (!dateDirent.isDirectory()) continue;
        const dateFolderPath = path.join(outputDir, dateDirent.name);
        const children = await fs.readdir(dateFolderPath, { withFileTypes: true });
        // Find the first subfolder (not file)
        const firstSubfolder = children.find((c) => c.isDirectory());
        if (firstSubfolder) {
            const newName = `${dateDirent.name}_${firstSubfolder.name}`;
            const newPath = path.join(outputDir, newName);
            // Only rename if the new path does not already exist
            if (!(await fs.pathExists(newPath))) {
                await fs.rename(dateFolderPath, newPath);
            }
        }
    }
    if (failedFiles.length > 0) {
        const failLogPath = path.join(outputDir, 'not_copied_files.txt');
        await fs.writeFile(failLogPath, failedFiles.join(os.EOL), 'utf8');
        console.log(`Wrote list of not copied files to: ${failLogPath}`);
    }
    console.log(`All done! Processed ${total} files.`);
}

// Usage: node build/index.js <inputDir> <outputDir>
if (require.main === module) {
    const [inputDir, outputDir] = process.argv.slice(2);
    if (!inputDir || !outputDir) {
        console.error('Usage: node build/index.js <inputDir> <outputDir>');
        process.exit(1);
    }
    main(inputDir, outputDir).catch(err => {
        console.error(err);
        process.exit(1);
    });
}
