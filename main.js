const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const multer = require('multer');
const XLSX = require('xlsx');
const fs = require('fs');
const mammoth = require('mammoth');
const pdf = require('pdf-parse');
const archiver = require('archiver');

// Fix GPU errors
app.disableHardwareAcceleration();

const expressApp = express();
const server = http.createServer(expressApp);
const io = socketIO(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

let mainWindow;
let studentWindows = [];
let serverPort = 3000;

// Server data storage
let examData = {
  examName: '',
  papers: { A: null, B: null },
  supplementary: null,
  examTime: 60,
  students: [],
  studentTimes: {},
  examStarted: false,
  numQuestions: 3,
  submissions: {}
};

// Configure multer
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, 'uploads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + '-' + file.originalname);
  }
});
const upload = multer({ storage });

// Express middleware
expressApp.use(express.json());

// Serve React frontend static files (CSS, JS, images) FIRST
expressApp.use(express.static(path.join(__dirname, 'front_end'), {
  maxAge: '1d',
  etag: false // Disable caching during development
}));

// Then serve other static files from root
expressApp.use(express.static(__dirname));

// Serve HTML files - React app will be served from root
expressApp.get('/', (req, res) => {
  const frontendPath = path.join(__dirname, 'front_end', 'index.html');
  console.log('📁 Looking for React app at:', frontendPath);
  console.log('📁 File exists?', fs.existsSync(frontendPath));
  
  if (fs.existsSync(frontendPath)) {
    console.log('✅ Serving React app');
    res.sendFile(frontendPath);
  } else {
    // Fallback to old HTML if React build doesn't exist
    console.log('⚠️ React build not found, using old HTML');
    res.sendFile(path.join(__dirname, 'index.html'));
  }
});

expressApp.get('/student.html', (req, res) => {
  const frontendPath = path.join(__dirname, 'front_end', 'index.html');
  console.log('📁 Student page - Looking for:', frontendPath);
  
  if (fs.existsSync(frontendPath)) {
    console.log('✅ Serving React app for student');
    res.sendFile(frontendPath);
  } else {
    // Fallback to old HTML if React build doesn't exist
    console.log('⚠️ React build not found, using old HTML');
    res.sendFile(path.join(__dirname, 'student.html'));
  }
});

// Helper function to read file content
async function readFileContent(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') {
    const dataBuffer = fs.readFileSync(filePath);
    const data = await pdf(dataBuffer);
    return data.text;
  } else if (ext === '.docx') {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value;
  }
  return fs.readFileSync(filePath, 'utf8');
}

// API Routes
expressApp.post('/api/upload/paper', upload.single('file'), async (req, res) => {
  console.log('📄 Uploading paper:', req.body.type);
  try {
    const { type } = req.body;
    const ext = path.extname(req.file.originalname).toLowerCase();
    
    // Store file path and metadata instead of parsing content
    examData.papers[type] = { 
      filename: req.file.originalname,
      path: req.file.path,
      mimetype: req.file.mimetype,
      extension: ext
    };
    
    console.log('✅ Paper', type, 'uploaded successfully');
    res.json({ success: true, filename: req.file.originalname });
  } catch (error) {
    console.error('❌ Paper upload error:', error);
    res.json({ success: false, message: error.message });
  }
});

expressApp.post('/api/upload/supplementary', upload.single('file'), async (req, res) => {
  console.log('📄 Uploading supplementary material');
  try {
    const ext = path.extname(req.file.originalname).toLowerCase();
    
    // Store file path and metadata instead of parsing content
    examData.supplementary = { 
      filename: req.file.originalname,
      path: req.file.path,
      mimetype: req.file.mimetype,
      extension: ext
    };
    
    console.log('✅ Supplementary uploaded successfully');
    res.json({ success: true, filename: req.file.originalname });
  } catch (error) {
    console.error('❌ Supplementary upload error:', error);
    res.json({ success: false, message: error.message });
  }
});

expressApp.post('/api/upload/students', upload.single('file'), (req, res) => {
  console.log('📋 Uploading students Excel');
  try {
    const workbook = XLSX.readFile(req.file.path);
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const data = XLSX.utils.sheet_to_json(sheet, { header: 1 });
    
    console.log('Raw Excel data:', data);
    
    examData.students = data.slice(1)
      .filter(row => row && row[0])
      .map(row => ({ 
        rollNumber: String(row[0]).trim(), 
        loggedIn: false 
      }));
    
    examData.students.forEach(s => {
      examData.studentTimes[s.rollNumber] = examData.examTime;
    });
    
    console.log(`✅ Loaded ${examData.students.length} students:`);
    examData.students.forEach(s => console.log('  -', s.rollNumber));
    
    res.json({ success: true, count: examData.students.length });
  } catch (error) {
    console.error('❌ Excel upload error:', error);
    res.json({ success: false, message: error.message });
  }
});

expressApp.post('/api/exam/config', (req, res) => {
  console.log('⚙️ Setting exam config:', req.body);
  const { examName, examTime, numQuestions } = req.body;
  
  if (examName) examData.examName = examName;
  examData.examTime = examTime;
  examData.numQuestions = numQuestions;
  
  examData.students.forEach(s => {
    examData.studentTimes[s.rollNumber] = examTime;
  });
  
  console.log('✅ Config saved:', { examName: examData.examName, examTime, numQuestions });
  res.json({ success: true });
});

expressApp.post('/api/student/time', (req, res) => {
  const { rollNumber, adjustment } = req.body;
  console.log(`⏱️ Adjusting time for ${rollNumber}: ${adjustment > 0 ? '+' : ''}${adjustment} min`);
  
  examData.studentTimes[rollNumber] = (examData.studentTimes[rollNumber] || examData.examTime) + adjustment;
  io.emit('timeUpdate', { rollNumber, newTime: examData.studentTimes[rollNumber] });
  
  console.log(`✅ New time for ${rollNumber}: ${examData.studentTimes[rollNumber]} min`);
  res.json({ success: true, newTime: examData.studentTimes[rollNumber] });
});

expressApp.post('/api/student/login', (req, res) => {
  const { rollNumber } = req.body;
  console.log('\n🔐 LOGIN ATTEMPT');
  console.log('Roll Number:', rollNumber);
  console.log('Total students in system:', examData.students.length);
  console.log('All students:', examData.students.map(s => s.rollNumber));
  
  const student = examData.students.find(s => s.rollNumber === rollNumber);
  
  if (!student) {
    console.log('❌ Invalid roll number');
    return res.json({ success: false, message: 'Invalid roll number. Please check with your teacher.' });
  }
  
  if (student.loggedIn) {
    console.log('❌ Already logged in');
    return res.json({ success: false, message: 'This roll number is already logged in.' });
  }
  
  student.loggedIn = true;
  console.log('✅ Login successful!');
  console.log('Exam started:', examData.examStarted);
  
  res.json({ success: true, examStarted: examData.examStarted });
});

expressApp.post('/api/student/select-paper', (req, res) => {
  const { rollNumber, paper } = req.body;
  console.log(`📝 ${rollNumber} selected Paper ${paper}`);
  
  const student = examData.students.find(s => s.rollNumber === rollNumber);
  if (student) {
    student.selectedPaper = paper;
    const paperData = examData.papers[paper];
    const supplementaryData = examData.supplementary;
    
    if (!paperData) {
      return res.json({ success: false, message: 'Paper not available' });
    }
    
    console.log(`✅ Sending paper ${paper} info to ${rollNumber}`);
    res.json({ 
      success: true, 
      paperFile: {
        filename: paperData.filename,
        url: `/api/file/paper/${paper}`,
        extension: paperData.extension
      },
      supplementaryFile: supplementaryData ? {
        filename: supplementaryData.filename,
        url: '/api/file/supplementary',
        extension: supplementaryData.extension
      } : null,
      numQuestions: examData.numQuestions,
      timeLimit: examData.studentTimes[rollNumber]
    });
  } else {
    res.json({ success: false });
  }
});

// Serve paper files
expressApp.get('/api/file/paper/:type', (req, res) => {
  const { type } = req.params;
  const paper = examData.papers[type];
  
  if (!paper) {
    return res.status(404).send('Paper not found');
  }
  
  res.sendFile(paper.path);
});

// Serve supplementary file
expressApp.get('/api/file/supplementary', (req, res) => {
  if (!examData.supplementary) {
    return res.status(404).send('Supplementary file not found');
  }
  
  res.sendFile(examData.supplementary.path);
});

expressApp.post('/api/exam/start', (req, res) => {
  console.log('\n🚀 STARTING EXAM');
  examData.examStarted = true;
  
  io.emit('examStarted', { 
    numQuestions: examData.numQuestions
  });
  
  console.log('✅ Exam started! Broadcast sent to all students');
  res.json({ success: true });
});

expressApp.post('/api/exam/stop', async (req, res) => {
  console.log('\n🛑 STOPPING EXAM');
  examData.examStarted = false;
  
  // Create zip folder
  const zipPath = path.join(__dirname, 'submissions.zip');
  const output = fs.createWriteStream(zipPath);
  const archive = archiver('zip', { zlib: { level: 9 } });
  
  archive.pipe(output);
  
  // Create submissions structure
  const submissionsDir = path.join(__dirname, 'temp_submissions');
  if (fs.existsSync(submissionsDir)) {
    fs.rmSync(submissionsDir, { recursive: true, force: true });
  }
  fs.mkdirSync(submissionsDir, { recursive: true });
  
  // Organize submissions
  for (const [rollNumber, data] of Object.entries(examData.submissions)) {
    const student = examData.students.find(s => s.rollNumber === rollNumber);
    const paper = student?.selectedPaper || 'A';
    const studentDir = path.join(submissionsDir, `Paper${paper}`, rollNumber);
    fs.mkdirSync(studentDir, { recursive: true });
    
    if (data.codes) {
      data.codes.forEach((code, idx) => {
        const ext = code.language === 'cpp' ? 'cpp' : code.language === 'c' ? 'c' : 'py';
        fs.writeFileSync(path.join(studentDir, `Q${idx + 1}.${ext}`), code.code);
      });
    }
  }
  
  archive.directory(submissionsDir, false);
  await archive.finalize();
  
  output.on('close', () => {
    io.emit('examStopped');
    console.log('✅ Exam stopped! Submissions saved to:', zipPath);
    res.json({ success: true, zipPath });
  });
});

expressApp.post('/api/submit', (req, res) => {
  const { rollNumber, codes, finalSubmit } = req.body;
  examData.submissions[rollNumber] = { 
    codes,
    submittedAt: new Date().toISOString(),
    finalSubmit: finalSubmit || false
  };
  
  if (finalSubmit) {
    console.log(`📤 FINAL SUBMISSION from ${rollNumber}`);
  } else {
    console.log(`💾 Progress saved for ${rollNumber}`);
  }
  
  res.json({ success: true });
});

expressApp.post('/api/student/complete', (req, res) => {
  const { rollNumber } = req.body;
  const student = examData.students.find(s => s.rollNumber === rollNumber);
  
  if (student) {
    student.completed = true;
    student.completedAt = new Date().toISOString();
    console.log(`✅ ${rollNumber} completed the exam`);
    
    // Notify teacher dashboard
    io.emit('studentCompleted', { rollNumber });
    
    res.json({ success: true });
  } else {
    res.json({ success: false });
  }
});

expressApp.post('/api/execute', async (req, res) => {
  const { language, code, input } = req.body;
  
  const languageIds = { c: 50, cpp: 54, python: 71 };
  const languageId = languageIds[language];
  
  // Configuration: Choose between RapidAPI or Self-Hosted Judge0
  const USE_RAPIDAPI = false; // Set to true to use RapidAPI, false for self-hosted
  const RAPIDAPI_KEY = 'YOUR_RAPIDAPI_KEY_HERE'; // Replace with your actual key if using RapidAPI
  
  try {
    const axios = require('axios');
    let response;
    
    if (USE_RAPIDAPI) {
      // Option 1: RapidAPI Judge0
      console.log('🔄 Executing code via RapidAPI Judge0...');
      response = await axios.post('https://judge0-ce.p.rapidapi.com/submissions?wait=true', {
        source_code: Buffer.from(code).toString('base64'),
        language_id: languageId,
        stdin: Buffer.from(input || '').toString('base64')
      }, {
        headers: {
          'content-type': 'application/json',
          'X-RapidAPI-Key': RAPIDAPI_KEY,
          'X-RapidAPI-Host': 'judge0-ce.p.rapidapi.com'
        },
        timeout: 10000
      });
    } else {
      // Option 2: Self-Hosted Judge0
      console.log('🔄 Executing code via Self-Hosted Judge0...');
      response = await axios.post('http://localhost:2358/submissions?wait=true', {
        source_code: Buffer.from(code).toString('base64'),
        language_id: languageId,
        stdin: Buffer.from(input || '').toString('base64')
      }, {
        headers: {
          'content-type': 'application/json'
        },
        timeout: 10000
      });
    }
    
    const result = response.data;
    const output = result.stdout ? Buffer.from(result.stdout, 'base64').toString() : '';
    const error = result.stderr ? Buffer.from(result.stderr, 'base64').toString() : '';
    const compileError = result.compile_output ? Buffer.from(result.compile_output, 'base64').toString() : '';
    
    console.log('✅ Code execution completed');
    res.json({ 
      success: true, 
      output: output || error || compileError || 'No output',
      status: result.status.description
    });
  } catch (error) {
    console.error('❌ Code execution error:', error.message);
    res.json({ 
      success: false, 
      output: 'Execution error.\n\nMake sure Judge0 is running:\n- Self-hosted: localhost:2358\n- RapidAPI: Check your API key\n\nError: ' + error.message
    });
  }
});

expressApp.get('/api/status', (req, res) => {
  res.json({ 
    students: examData.students,
    examStarted: examData.examStarted,
    examName: examData.examName,
    papers: { A: !!examData.papers.A, B: !!examData.papers.B },
    supplementary: !!examData.supplementary,
    numQuestions: examData.numQuestions,
    examTime: examData.examTime
  });
});

// React Router fallback - MUST be last route
expressApp.get('*', (req, res) => {
  // Don't interfere with API routes
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  
  const frontendPath = path.join(__dirname, 'front_end', 'index.html');
  console.log('📁 Fallback route - Looking for:', frontendPath);
  
  if (fs.existsSync(frontendPath)) {
    console.log('✅ Serving React app (fallback)');
    res.sendFile(frontendPath);
  } else {
    console.log('❌ React app not found');
    res.status(404).send('Page not found');
  }
});

// Socket.IO
io.on('connection', (socket) => {
  console.log('🔌 Client connected:', socket.id);
  
  socket.on('disconnect', () => {
    console.log('🔌 Client disconnected:', socket.id);
  });
});

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.loadURL('http://localhost:3000');
}

app.whenReady().then(() => {
  server.listen(serverPort, '0.0.0.0', () => {
    console.log('\n========================================');
    console.log('🚀 EXAM SYSTEM STARTED');
    console.log('========================================');
    console.log(`📡 Server running on port ${serverPort}`);
    console.log(`🌐 Teacher Dashboard: http://localhost:${serverPort}`);
    console.log(`👨‍🎓 Student Access: http://[YOUR_IP]:${serverPort}/student.html`);
    console.log('========================================\n');
  });
  
  createMainWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

ipcMain.on('create-student-window', (event, rollNumber) => {
  createStudentWindow(rollNumber);
});