import React, { useState, useCallback, useEffect } from 'react';
import { Header } from '@/components/Header';
import { ResultsTable } from '@/components/ResultsTable';
import { ParsedResume, ResumeData } from '@/types';
import { extractResumeData } from '@/services/geminiService';
import { fileToBase64, downloadCSV, generateCSVContent } from '@/utils/fileHelpers';
import { Upload, Download, Trash2, X, Save, CheckCircle2, XCircle, Zap, Package, Code, Settings, Cloud, Loader2 } from 'lucide-react';
import JSZip from 'jszip';

const GAS_SCRIPT_CODE = `
function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    const action = data.action;

    if (action === 'test') {
      return ContentService.createTextOutput(JSON.stringify({ result: 'success', message: 'Connection established' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (action === 'upload') {
      const folderId = "ROOT"; 
      let folder;
      if (folderId === "ROOT") {
        folder = DriveApp.getRootFolder();
      } else {
        try {
          folder = DriveApp.getFolderById(folderId);
        } catch (e) {
          folder = DriveApp.getRootFolder();
        }
      }

      const blob = Utilities.newBlob(Utilities.base64Decode(data.fileContent), data.mimeType, data.filename);
      const file = folder.createFile(blob);
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      const fileUrl = file.getUrl();

      const sheetName = "履歷收集表_AI解析";
      let ss;
      const files = DriveApp.getFilesByName(sheetName);
      if (files.hasNext()) {
        const file = files.next();
        ss = SpreadsheetApp.open(file);
      } else {
        ss = SpreadsheetApp.create(sheetName);
      }

      let sheet = ss.getSheets()[0];
      if (sheet.getLastRow() === 0) {
        sheet.appendRow([
          "上傳時間", "姓名", "性別", "出生日期", "手機", 
          "工作經驗", "特殊身份", "最近公司", "最近職稱", "戶籍縣市", "檔案連結"
        ]);
      }

      const r = data.resumeData;
      sheet.appendRow([
        new Date(),
        r.name,
        r.gender,
        r.dob,
        r.mobile,
        r.workExperienceYears,
        r.specialIdentity,
        r.lastCompanyName,
        r.lastJobTitle,
        r.householdCity,
        fileUrl
      ]);

      return ContentService.createTextOutput(JSON.stringify({ 
        result: 'success', 
        url: fileUrl 
      })).setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(JSON.stringify({ result: 'error', error: 'Invalid action' }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (f) {
    return ContentService.createTextOutput(JSON.stringify({ result: 'error', error: f.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
`;

export const App = () => {
  const [resumes, setResumes] = useState<ParsedResume[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [scriptUrl, setScriptUrl] = useState<string>('');
  const [showSettings, setShowSettings] = useState(false);
  const [tempScriptUrl, setTempScriptUrl] = useState('');
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testMessage, setTestMessage] = useState('');

  useEffect(() => {
    const savedUrl = localStorage.getItem('gas_script_url');
    if (savedUrl) {
      setScriptUrl(savedUrl);
      setTempScriptUrl(savedUrl);
    }
  }, []);

  const saveSettings = () => {
    if (tempScriptUrl && !tempScriptUrl.includes('/exec')) {
       if (!window.confirm('警告：這個網址看起來不像正確的 Web App 網址 (通常以 /exec 結尾)。確定要儲存嗎？')) {
         return;
       }
    }
    localStorage.setItem('gas_script_url', tempScriptUrl);
    setScriptUrl(tempScriptUrl);
    setShowSettings(false);
  };

  const handleTestConnection = async () => {
    if (!tempScriptUrl) {
      setTestStatus('error');
      setTestMessage('請先輸入網址');
      return;
    }
    if (tempScriptUrl.includes('/edit')) {
      setTestStatus('error');
      setTestMessage('錯誤：這是「編輯器」的網址，無法接受連線。請檢查網址是否以 /exec 結尾。');
      return;
    }
    setTestStatus('testing');
    setTestMessage('正在連線至 Google Apps Script...');
    try {
      const payload = { action: 'test' };
      const response = await fetch(tempScriptUrl, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const result = await response.json();
      if (result.result === 'success') {
        setTestStatus('success');
        setTestMessage('連線成功！Script 設定正確。');
      } else {
        const errorStr = result.error || '';
        setTestStatus('error');
        setTestMessage(`連線失敗：Script 回傳錯誤 - ${errorStr}`);
      }
    } catch (error: any) {
      console.error("Connection test failed:", error);
      setTestStatus('error');
      setTestMessage(`無法連線。請檢查：1. 網址是否正確 2. 部署權限是否為「任何人」。錯誤: ${error.message}`);
    }
  };

  const uploadToScript = async (file: File, base64: string, resumeData: ResumeData, url: string): Promise<string> => {
    try {
      const payload = {
        action: 'upload',
        filename: file.name,
        mimeType: file.type || 'application/pdf',
        fileContent: base64,
        resumeData: resumeData
      };
      const response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const result = await response.json();
      if (result.result === 'success' && result.url) {
        return result.url;
      } else {
        throw new Error(result.error || 'Script returned error');
      }
    } catch (error) {
      console.error("Upload to Script failed:", error);
      throw error;
    }
  };

  const processQueue = async (currentList: ParsedResume[], files: File[], newIds: string[]) => {
    setProcessing(true);
    const fileMap: Record<string, File> = {};
    newIds.forEach((id, index) => { fileMap[id] = files[index]; });
    for (const id of newIds) {
      const file = fileMap[id];
      setResumes(prev => prev.map(r => r.id === id ? { ...r, status: 'processing' } : r));
      try {
        const base64 = await fileToBase64(file);
        const mimeType = file.type || 'application/pdf'; 
        const extractedData: ResumeData = await extractResumeData(base64, mimeType);
        let finalFileLink = '';
        if (scriptUrl) {
           try {
             finalFileLink = await uploadToScript(file, base64, extractedData, scriptUrl);
           } catch (uploadErr: any) {
             console.error("Cloud upload failed, falling back to local", uploadErr);
             let errorMsg = uploadErr.message || uploadErr;
             if (errorMsg.includes('newBlob')) errorMsg = "Apps Script 版本過舊，請重新部署「新版本」";
             console.warn(`檔案「${file.name}」解析成功，但上傳雲端失敗。${errorMsg}`);
             finalFileLink = URL.createObjectURL(file);
           }
        } else {
           finalFileLink = URL.createObjectURL(file);
           await new Promise(resolve => setTimeout(resolve, 500));
        }
        setResumes(prev => prev.map(r => r.id === id ? { ...r, status: 'success', data: extractedData, fileLink: finalFileLink } : r));
      } catch (error) {
        console.error(`Error processing ${file.name}`, error);
        setResumes(prev => prev.map(r => r.id === id ? { ...r, status: 'error', errorMsg: '解析失敗' } : r));
      }
    }
    setProcessing(false);
  };

  const handleFiles = useCallback(async (files: FileList | null) => {
    if (!files) return;
    const newResumes: ParsedResume[] = Array.from(files).map((file) => ({
      id: Math.random().toString(36).substring(2, 9),
      fileName: file.name,
      uploadDate: new Date().toISOString().split('T')[0],
      status: 'pending',
      fileLink: '', 
    }));
    setResumes((prev) => [...prev, ...newResumes]);
    processQueue([...resumes, ...newResumes], Array.from(files), newResumes.map(r => r.id));
  }, [resumes, scriptUrl]);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    handleFiles(e.dataTransfer.files);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const handleExport = () => {
    const csv = generateCSVContent(resumes);
    const date = new Date().toISOString().split('T')[0];
    downloadCSV(csv, `履歷匯出_${date}.csv`);
  };

  const handleClear = () => {
    if(window.confirm("確定要清除所有資料嗎？")) setResumes([]);
  };

  const handleCopyCode = () => {
    navigator.clipboard.writeText(GAS_SCRIPT_CODE).then(() => {
      alert('程式碼已複製到剪貼簿！');
    });
  };

  const handleDownloadProject = async () => {
    alert('這個按鈕在此預覽模式無作用，請使用上方工具列的「下載原始碼」功能');
  };

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col font-sans">
      <Header onSettingsClick={() => setShowSettings(true)} isConfigured={!!scriptUrl} />

      <main className="flex-grow max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
        {/* Actions Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
           <div className="flex space-x-2">
              <button 
                onClick={() => document.getElementById('file-input')?.click()}
                className="inline-flex items-center px-4 py-2 border border-transparent rounded-lg shadow-sm text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
              >
                <Upload className="w-4 h-4 mr-2" />
                上傳履歷
              </button>
              <input 
                id="file-input" 
                type="file" 
                multiple 
                accept=".pdf,image/*" 
                className="hidden"
                onChange={(e) => handleFiles(e.target.files)}
              />
              <button 
                onClick={handleExport}
                disabled={resumes.length === 0}
                className="inline-flex items-center px-4 py-2 border border-gray-300 rounded-lg shadow-sm text-sm font-medium text-gray-700 bg-white hover:bg-gray-50 focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Download className="w-4 h-4 mr-2" />
                匯出 Excel/CSV
              </button>
           </div>
           
           <div className="flex space-x-2">
             <button 
                onClick={handleClear}
                disabled={resumes.length === 0}
                className="inline-flex items-center px-3 py-2 border border-transparent rounded-lg text-sm font-medium text-red-600 hover:bg-red-50 focus:outline-none disabled:opacity-50"
              >
                <Trash2 className="w-4 h-4 mr-1" />
                清除列表
              </button>
           </div>
        </div>

        {/* Drag & Drop Area */}
        <div 
          className={`relative border-2 border-dashed rounded-xl p-12 text-center transition-all duration-200 ease-in-out ${
            isDragOver ? 'border-blue-500 bg-blue-50' : 'border-gray-300 bg-white hover:border-gray-400'
          }`}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
        >
          <div className="flex flex-col items-center justify-center">
            <div className="p-4 bg-blue-100 rounded-full mb-4">
               <Upload className={`w-8 h-8 ${isDragOver ? 'text-blue-600' : 'text-blue-500'}`} />
            </div>
            <h3 className="text-lg font-medium text-gray-900">將履歷檔案拖放到這裡</h3>
            <p className="mt-1 text-sm text-gray-500">支援 PDF 或圖片格式，可一次上傳多個檔案</p>
          </div>
        </div>

        {/* Results Table */}
        <ResultsTable resumes={resumes} />
      </main>

      {/* Settings Modal */}
      {showSettings && (
        <div className="fixed inset-0 z-50 overflow-y-auto" aria-labelledby="modal-title" role="dialog" aria-modal="true">
          <div className="flex items-end justify-center min-h-screen pt-4 px-4 pb-20 text-center sm:block sm:p-0">
            <div className="fixed inset-0 bg-gray-500 bg-opacity-75 transition-opacity" aria-hidden="true" onClick={() => setShowSettings(false)}></div>

            <span className="hidden sm:inline-block sm:align-middle sm:h-screen" aria-hidden="true">&#8203;</span>

            <div className="inline-block align-bottom bg-white rounded-lg px-4 pt-5 pb-4 text-left overflow-hidden shadow-xl transform transition-all sm:my-8 sm:align-middle sm:max-w-2xl sm:w-full sm:p-6">
              <div className="absolute top-0 right-0 pt-4 pr-4">
                <button
                  type="button"
                  className="bg-white rounded-md text-gray-400 hover:text-gray-500 focus:outline-none"
                  onClick={() => setShowSettings(false)}
                >
                  <X className="h-6 w-6" />
                </button>
              </div>
              
              <div className="sm:flex sm:items-start">
                <div className="mx-auto flex-shrink-0 flex items-center justify-center h-12 w-12 rounded-full bg-blue-100 sm:mx-0 sm:h-10 sm:w-10">
                  <Settings className="h-6 w-6 text-blue-600" />
                </div>
                <div className="mt-3 text-center sm:mt-0 sm:ml-4 sm:text-left w-full">
                  <h3 className="text-lg leading-6 font-medium text-gray-900" id="modal-title">
                    系統設定
                  </h3>
                  
                  <div className="mt-4 space-y-6">
                    {/* Section 1: Download Source */}
                    <div className="bg-gray-50 p-4 rounded-lg border border-gray-200">
                      <h4 className="text-sm font-semibold text-gray-900 flex items-center mb-2">
                        <Package className="w-4 h-4 mr-2" />
                        部署此專案 (Vercel)
                      </h4>
                      <p className="text-xs text-gray-500 mb-3">
                        下載完整原始碼，以便上傳至 GitHub 並部署到 Vercel。
                      </p>
                      <button
                        onClick={handleDownloadProject}
                        className="inline-flex items-center px-3 py-2 border border-gray-300 shadow-sm text-sm leading-4 font-medium rounded-md text-gray-700 bg-white hover:bg-gray-50 focus:outline-none"
                      >
                        <Download className="w-4 h-4 mr-2" />
                        下載原始碼 (.zip)
                      </button>
                    </div>

                    {/* Section 2: Google Apps Script */}
                    <div className="bg-gray-50 p-4 rounded-lg border border-gray-200">
                      <h4 className="text-sm font-semibold text-gray-900 flex items-center mb-2">
                        <Cloud className="w-4 h-4 mr-2" />
                        Google Drive / Sheets 同步設定
                      </h4>
                      
                      <div className="space-y-3">
                        <div>
                           <label className="block text-xs font-medium text-gray-700 mb-1">Step 1: 取得 Google Apps Script 程式碼</label>
                           <div className="flex gap-2">
                             <button
                                onClick={handleCopyCode}
                                className="flex-1 inline-flex items-center justify-center px-3 py-2 border border-gray-300 shadow-sm text-sm font-medium rounded-md text-gray-700 bg-white hover:bg-gray-50"
                             >
                               <Code className="w-4 h-4 mr-2" />
                               複製 Apps Script 程式碼
                             </button>
                             <a 
                               href="https://script.google.com/home/start" 
                               target="_blank" 
                               rel="noreferrer"
                               className="inline-flex items-center justify-center px-3 py-2 border border-gray-300 shadow-sm text-sm font-medium rounded-md text-blue-600 bg-white hover:bg-blue-50"
                             >
                               前往 Google Script
                             </a>
                           </div>
                        </div>

                        <div>
                          <label htmlFor="script-url" className="block text-xs font-medium text-gray-700 mb-1">
                            Step 2: 貼上部署後的 Web App URL (結尾應為 /exec)
                          </label>
                          <div className="flex rounded-md shadow-sm">
                            <input
                              type="text"
                              name="script-url"
                              id="script-url"
                              className="flex-1 min-w-0 block w-full px-3 py-2 rounded-l-md border-gray-300 text-sm focus:ring-blue-500 focus:border-blue-500 border"
                              placeholder="https://script.google.com/.../exec"
                              value={tempScriptUrl}
                              onChange={(e) => setTempScriptUrl(e.target.value)}
                            />
                            <button
                              type="button"
                              onClick={handleTestConnection}
                              className="inline-flex items-center px-4 py-2 border border-l-0 border-gray-300 rounded-r-md bg-gray-50 text-sm font-medium text-gray-700 hover:bg-gray-100"
                            >
                              <Zap className="w-4 h-4 mr-1" />
                              測試連線
                            </button>
                          </div>
                          {testStatus !== 'idle' && (
                            <div className={`mt-2 text-xs flex items-center ${
                              testStatus === 'success' ? 'text-green-600' : 
                              testStatus === 'testing' ? 'text-blue-600' : 'text-red-600'
                            }`}>
                              {testStatus === 'testing' && <Loader2 className="w-3 h-3 mr-1 animate-spin" />}
                              {testStatus === 'success' && <CheckCircle2 className="w-3 h-3 mr-1" />}
                              {testStatus === 'error' && <XCircle className="w-3 h-3 mr-1" />}
                              <span className="whitespace-pre-line">{testMessage}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              
              <div className="mt-5 sm:mt-4 sm:flex sm:flex-row-reverse">
                <button
                  type="button"
                  className="w-full inline-flex justify-center rounded-md border border-transparent shadow-sm px-4 py-2 bg-blue-600 text-base font-medium text-white hover:bg-blue-700 focus:outline-none sm:ml-3 sm:w-auto sm:text-sm"
                  onClick={saveSettings}
                >
                  <Save className="w-4 h-4 mr-2" />
                  儲存設定
                </button>
                <button
                  type="button"
                  className="mt-3 w-full inline-flex justify-center rounded-md border border-gray-300 shadow-sm px-4 py-2 bg-white text-base font-medium text-gray-700 hover:bg-gray-50 focus:outline-none sm:mt-0 sm:w-auto sm:text-sm"
                  onClick={() => setShowSettings(false)}
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};