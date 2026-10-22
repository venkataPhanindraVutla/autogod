//! Windows Search through `Windows.Storage.Search`: a deep file query over one folder, answered by
//! the indexer only (`IndexerOption::OnlyUseIndexer`), so a folder the index does not cover gives an
//! empty list quickly instead of a slow walk. The filter is the AQS text built in `search.rs`.

use windows::core::HSTRING;
use windows::Storage::Search::{FolderDepth, IndexerOption, QueryOptions};
use windows::Storage::StorageFolder;
use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};

use super::com;
use crate::search::{aqs_filter, SearchAnswer, SearchBackend, SearchError, SearchRequest};

pub struct WindowsSearch;

const PAGE: u32 = 1000;

fn classify(error: &windows::core::Error) -> SearchError {
    let code = error.code();
    if code == ERROR_ACCESS_DENIED.to_hresult() {
        SearchError::Denied("the folder cannot be read".to_string())
    } else if code == ERROR_FILE_NOT_FOUND.to_hresult() || code == ERROR_PATH_NOT_FOUND.to_hresult() {
        SearchError::NotFound
    } else {
        SearchError::Unavailable(
            "Windows Search could not be queried: the search service may be stopped or indexing is off".to_string(),
        )
    }
}

impl SearchBackend for WindowsSearch {
    fn query(&self, request: &SearchRequest) -> Result<SearchAnswer, SearchError> {
        com();
        let folder = StorageFolder::GetFolderFromPathAsync(&HSTRING::from(request.root.as_str()))
            .and_then(|op| op.join())
            .map_err(|e| classify(&e))?;
        let options = QueryOptions::new().map_err(|e| classify(&e))?;
        options.SetFolderDepth(FolderDepth::Deep).map_err(|e| classify(&e))?;
        options.SetIndexerOption(IndexerOption::OnlyUseIndexer).map_err(|e| classify(&e))?;
        let filter = aqs_filter(request);
        if !filter.is_empty() {
            options.SetApplicationSearchFilter(&HSTRING::from(filter)).map_err(|e| classify(&e))?;
        }
        let query = folder.CreateFileQueryWithOptions(&options).map_err(|e| classify(&e))?;
        let mut files = Vec::new();
        let mut start = 0u32;
        while files.len() < request.limit {
            let want = PAGE.min((request.limit - files.len()) as u32);
            let page = query.GetFilesAsync(start, want).and_then(|op| op.join()).map_err(|e| classify(&e))?;
            let count = page.Size().map_err(|e| classify(&e))?;
            if count == 0 {
                break;
            }
            for file in page {
                if let Ok(path) = file.Path() {
                    files.push(path.to_string());
                }
            }
            start += count;
        }
        Ok(SearchAnswer { files })
    }
}
