import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir:'./browser',
  workers:1,
  timeout:30000,
  use:{baseURL:'http://127.0.0.1:3217',browserName:'chromium'},
  webServer:{
    command:'node browser/fixture-server.js',
    url:'http://127.0.0.1:3217/api/health',
    reuseExistingServer:false,
    timeout:20000,
    env:{PORT:'3217',CRICKET_API_TOKEN:'',OPENAI_API_KEY:'',NEWS_RSS_URL:'',NEWS_PUBLISHER:''}
  }
});
